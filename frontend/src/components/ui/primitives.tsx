"use client";

import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { CARDANOSCAN, shortHex } from "@/lib/format";
import { ArrowUpRight, Check, Close, Copy, Spinner } from "./icons";

export function cx(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}

/* ------------------------------------------------------------------ Button */

type ButtonVariant = "primary" | "tinted" | "secondary" | "ghost" | "danger";
type ButtonSize = "lg" | "md" | "sm";

const variantClass: Record<ButtonVariant, string> = {
  primary: "bg-action text-ink hover:bg-action-hover disabled:bg-sunken disabled:text-ink-3",
  tinted: "bg-action-tint text-action-soft hover:bg-[#15244A] disabled:bg-sunken disabled:text-ink-3",
  secondary: "bg-raised text-ink hover:bg-hover disabled:text-ink-3",
  ghost: "text-ink-2 hover:bg-raised hover:text-ink disabled:text-ink-3",
  danger: "bg-critical/12 text-critical hover:bg-critical/20 disabled:text-ink-3",
};

const sizeClass: Record<ButtonSize, string> = {
  lg: "h-14 w-full rounded-lg px-6 text-title",
  md: "h-10 rounded-full px-4 text-label",
  sm: "h-8 rounded-full px-3 text-label",
};

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "primary", size = "md", loading, icon, className, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cx(
        "inline-flex shrink-0 select-none items-center justify-center gap-2 font-semibold transition-colors duration-150 disabled:cursor-not-allowed",
        variantClass[variant],
        sizeClass[size],
        className,
      )}
      {...rest}
    >
      {loading ? <Spinner className="h-4 w-4" /> : icon}
      {children}
    </button>
  );
});

export function IconButton({
  label,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cx(
        "inline-flex h-9 w-9 items-center justify-center rounded-full text-ink-2 transition-colors hover:bg-raised hover:text-ink disabled:opacity-50",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------- Chip */

type Tone = "neutral" | "positive" | "caution" | "critical" | "action";

const toneClass: Record<Tone, string> = {
  neutral: "bg-raised text-ink-2",
  positive: "bg-positive/12 text-positive",
  caution: "bg-caution/12 text-caution",
  critical: "bg-critical/12 text-critical",
  action: "bg-action-tint text-action-soft",
};

export function Chip({
  tone = "neutral",
  dot,
  children,
  className,
}: {
  tone?: Tone;
  dot?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-label",
        toneClass[tone],
        className,
      )}
    >
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />}
      {children}
    </span>
  );
}

/* --------------------------------------------------------------- Segmented */

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  className,
}: {
  value: T;
  options: { value: T; label: ReactNode }[];
  onChange: (v: T) => void;
  label: string;
  className?: string;
}) {
  return (
    <div role="tablist" aria-label={label} className={cx("inline-flex items-center gap-1", className)}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(o.value)}
            className={cx(
              "h-8 rounded-full px-3 text-label transition-colors",
              active ? "bg-hover text-ink" : "text-ink-2 hover:text-ink",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------- Copy / Hash */

export function useCopy(timeout = 1400) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), timeout);
    } catch {
      // clipboard unavailable (e.g. insecure context): nothing to report
    }
  };
  return { copied, copy };
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const { copied, copy } = useCopy();
  return (
    <button
      type="button"
      onClick={() => void copy(value)}
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      className="inline-flex h-7 w-7 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-hover hover:text-ink"
    >
      {copied ? <Check className="h-3.5 w-3.5 text-positive" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}

/** A hash/address: truncated in the middle, copyable, optionally linked to the explorer. */
export function Hash({
  value,
  href,
  head = 6,
  tail = 6,
  className,
}: {
  value: string;
  href?: string;
  head?: number;
  tail?: number;
  className?: string;
}) {
  return (
    <span className={cx("inline-flex min-w-0 items-center gap-0.5", className)}>
      <span className="truncate font-mono text-[0.8125rem] text-ink" title={value}>
        {shortHex(value, head, tail)}
      </span>
      <CopyButton value={value} />
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          aria-label="View on Cardanoscan"
          title="View on Cardanoscan"
          className="inline-flex h-7 w-7 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-hover hover:text-ink"
        >
          <ArrowUpRight className="h-3.5 w-3.5" />
        </a>
      )}
    </span>
  );
}

export const explorer = {
  tx: (hash: string) => `${CARDANOSCAN}/transaction/${hash}`,
  address: (addr: string) => `${CARDANOSCAN}/address/${addr}`,
  policy: (id: string) => `${CARDANOSCAN}/tokenPolicy/${id}`,
  stake: (addr: string) => `${CARDANOSCAN}/stakekey/${addr}`,
  pool: (id: string) => `${CARDANOSCAN}/pool/${id}`,
};

/* ------------------------------------------------------------------- Sheet */

/**
 * Dialog that is a bottom sheet on phones and a centred card from `sm` up.
 * Closes on Escape and backdrop click; focus moves into it on open.
 */
export function Sheet({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    panel.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6">
      <div className="absolute inset-0 animate-fade-in bg-black/60" onClick={onClose} aria-hidden="true" />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className="relative w-full animate-sheet-in rounded-t-xl bg-raised p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-overlay outline-hidden focus-visible:outline-hidden sm:max-w-[400px] sm:rounded-xl"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-title text-ink">{title}</h2>
          <IconButton label="Close" onClick={onClose} className="-mr-2">
            <Close className="h-5 w-5" />
          </IconButton>
        </div>
        {children}
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- Popover */

export function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return { open, setOpen, ref };
}

/* --------------------------------------------------------------- Skeleton */

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded-md bg-hover/70", className)} aria-hidden="true" />;
}
