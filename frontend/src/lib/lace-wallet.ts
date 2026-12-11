import { BrowserWallet, type IFetcher, type UTxO } from "@meshsdk/core";

/**
 * A CIP-30 wallet (e.g. Lace) wrapped so the dApp stays usable when the
 * extension misbehaves:
 *
 * - UTxOs are read from the chain provider (Demeter/Blockfrost), not from the
 *   wallet's own cache. Transactions are submitted through the provider, so the
 *   wallet only learns about them when it resyncs — until then it keeps
 *   reporting inputs that are already spent, and the next transaction can't be
 *   built or signed. The wallet is still asked for its addresses and signs.
 * - Every wallet call has a deadline, so the UI never hangs silently.
 * - If the extension shuts down the connection ("Remote API ... was shutdown"),
 *   the wallet is enabled again and the call retried once.
 *
 * It implements the subset of Mesh's wallet interface that `TxBuilder` uses
 * (`getChangeAddress`, `getNetworkId`, `getUtxos`, `signTx`).
 */

const READ_TIMEOUT_MS = 30_000;
const SIGN_TIMEOUT_MS = 5 * 60_000;

export class WalletUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletUnavailableError";
  }
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const info = (e as { info?: unknown; message?: unknown }).info ??
      (e as { message?: unknown }).message;
    if (typeof info === "string") return info;
  }
  return String(e);
}

/** Errors that mean the connection to the extension is gone, not a refusal. */
function isDeadConnection(e: unknown): boolean {
  if (e instanceof WalletUnavailableError) return true;
  return /shut ?down|no longer be used|disconnected|not connected|account changed|extension context invalidated/i.test(
    errorText(e),
  );
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string, walletName: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new WalletUnavailableError(
            `${walletName} did not answer (${what}) within ${Math.round(ms / 1000)}s. ` +
              `Unlock ${walletName}, check for a pending ${walletName} window, then reconnect.`,
          ),
        ),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class ChainBackedWallet {
  private inner: BrowserWallet;

  private constructor(
    private readonly walletId: string,
    readonly walletName: string,
    inner: BrowserWallet,
    private readonly fetcher: IFetcher,
  ) {
    this.inner = inner;
  }

  static async connect(walletId: string, walletName: string, fetcher: IFetcher): Promise<ChainBackedWallet> {
    const inner = await withTimeout(
      BrowserWallet.enable(walletId),
      SIGN_TIMEOUT_MS, // the first enable may wait for the user to authorize
      "connect",
      walletName,
    );
    return new ChainBackedWallet(walletId, walletName, inner, fetcher);
  }

  /** Run a wallet call with a deadline; reconnect and retry once if the connection died. */
  private async call<T>(what: string, fn: (w: BrowserWallet) => Promise<T>, ms = READ_TIMEOUT_MS): Promise<T> {
    try {
      return await withTimeout(fn(this.inner), ms, what, this.walletName);
    } catch (e) {
      if (!isDeadConnection(e)) throw e;
    }
    try {
      this.inner = await withTimeout(BrowserWallet.enable(this.walletId), READ_TIMEOUT_MS, "reconnect", this.walletName);
    } catch (e) {
      throw new WalletUnavailableError(
        `Lost the connection to ${this.walletName} and could not reconnect (${errorText(e)}). ` +
          `Unlock ${this.walletName}, reload the page and connect again.`,
      );
    }
    try {
      return await withTimeout(fn(this.inner), ms, what, this.walletName);
    } catch (e) {
      if (isDeadConnection(e)) {
        throw new WalletUnavailableError(
          `${this.walletName} is not responding (${errorText(e)}). Unlock it, reload the page and connect again.`,
        );
      }
      throw e;
    }
  }

  getChangeAddress = (): Promise<string> => this.call("getChangeAddress", (w) => w.getChangeAddress());

  getNetworkId = (): Promise<number> => this.call("getNetworkId", (w) => w.getNetworkId());

  /** The wallet's spendable UTxOs, as the chain (not the wallet's cache) sees them. */
  getUtxos = async (): Promise<UTxO[]> => {
    const [change, used] = await Promise.all([
      this.getChangeAddress(),
      this.call("getUsedAddresses", (w) => w.getUsedAddresses()),
    ]);
    const addresses = [...new Set([change, ...used])];
    const lists = await Promise.all(addresses.map((a) => this.fetcher.fetchAddressUTxOs(a)));
    const fromChain = lists.flat();
    // Mesh's provider answers [] on any HTTP error, so an empty answer may be a
    // provider failure rather than an empty wallet: fall back to the wallet.
    if (fromChain.length > 0) return fromChain;
    return this.call("getUtxos", (w) => w.getUtxos());
  };

  getLovelace = async (): Promise<bigint> => {
    const utxos = await this.getUtxos();
    return utxos.reduce((sum, u) => {
      const ada = u.output.amount.find((a) => a.unit === "lovelace");
      return sum + BigInt(ada?.quantity ?? "0");
    }, 0n);
  };

  /**
   * CIP-30 `signTx`: answers with the wallet's witness set (Mesh adds it to the
   * transaction). Opens the wallet's signing window.
   */
  signTx = (tx: string, partialSign = true): Promise<string> =>
    this.call("sign", (w) => w.signTx(tx, partialSign, false), SIGN_TIMEOUT_MS);
}

/**
 * Wait until the provider has the transaction in a block, so the next build
 * reads UTxOs that no longer include the inputs it spent.
 */
export async function waitForConfirmation(
  fetcher: IFetcher,
  txHash: string,
  { timeoutMs = 180_000, intervalMs = 5_000 } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetcher.fetchTxInfo(txHash);
      return true;
    } catch {
      // not on chain yet
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}
