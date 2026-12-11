//// Deterministic `blake2b_256` Merkle tree verification for RewardRail claims.
////
//// Leaf encoding (40 bytes, fixed-width big-endian):
////   leaf = blake2b_256(be4(index) || claimant_vkh_28 || be8(amount))
////
//// Internal node hashing:
////   Left(sibling)  -> blake2b_256(sibling || current)
////   Right(sibling) -> blake2b_256(current || sibling)

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash, blake2b_256}
use aiken/primitive/bytearray

/// One step in a Merkle inclusion proof, indicating whether the sibling sits
/// to the left or right of the running hash.
pub type ProofStep {
  Left(ByteArray)
  Right(ByteArray)
}

/// Compute the 32-byte `blake2b_256` leaf hash for a reward allocation.
pub fn hash_leaf(
  index: Int,
  claimant: VerificationKeyHash,
  amount: Int,
) -> ByteArray {
  expect index >= 0
  expect amount > 0
  expect bytearray.length(claimant) == 28
  let index_bytes = bytearray.from_int_big_endian(index, 4)
  let amount_bytes = bytearray.from_int_big_endian(amount, 8)
  blake2b_256(
    bytearray.concat(index_bytes, bytearray.concat(claimant, amount_bytes)),
  )
}

/// Hash a pair of 32-byte child nodes into their parent node.
pub fn hash_pair(left: ByteArray, right: ByteArray) -> ByteArray {
  blake2b_256(bytearray.concat(left, right))
}

/// Fold a Merkle proof from `leaf` up to the root.
pub fn compute_root(leaf: ByteArray, proof: List<ProofStep>) -> ByteArray {
  list.foldl(
    proof,
    leaf,
    fn(step, acc) {
      when step is {
        Left(sibling) -> hash_pair(sibling, acc)
        Right(sibling) -> hash_pair(acc, sibling)
      }
    },
  )
}

/// Verify that `leaf` is committed under `expected_root` via `proof`.
pub fn verify_proof(
  leaf: ByteArray,
  proof: List<ProofStep>,
  expected_root: ByteArray,
) -> Bool {
  bytearray.length(expected_root) == 32 && compute_root(leaf, proof) == expected_root
}

// --------------------------------- TESTS --------------------------------------

const vkh_a: VerificationKeyHash =
  #"11111111111111111111111111111111111111111111111111111111"

const vkh_b: VerificationKeyHash =
  #"22222222222222222222222222222222222222222222222222222222"

const vkh_c: VerificationKeyHash =
  #"33333333333333333333333333333333333333333333333333333333"

const vkh_d: VerificationKeyHash =
  #"44444444444444444444444444444444444444444444444444444444"

test single_leaf_merkle_proof() {
  let l0 = hash_leaf(0, vkh_a, 5_000_000)
  verify_proof(l0, [], l0)
}

test four_leaf_merkle_proof_all_leaves() {
  let l0 = hash_leaf(0, vkh_a, 5_000_000)
  let l1 = hash_leaf(1, vkh_b, 10_000_000)
  let l2 = hash_leaf(2, vkh_c, 15_000_000)
  let l3 = hash_leaf(3, vkh_d, 20_000_000)

  let n01 = hash_pair(l0, l1)
  let n23 = hash_pair(l2, l3)
  let root = hash_pair(n01, n23)

  verify_proof(l0, [Right(l1), Right(n23)], root) && verify_proof(
    l1,
    [Left(l0), Right(n23)],
    root,
  ) && verify_proof(l2, [Right(l3), Left(n01)], root) && verify_proof(
    l3,
    [Left(l2), Left(n01)],
    root,
  )
}

test invalid_amount_fails_merkle_proof() {
  let l0 = hash_leaf(0, vkh_a, 5_000_000)
  let l1 = hash_leaf(1, vkh_b, 10_000_000)
  let root = hash_pair(l0, l1)

  let forged = hash_leaf(0, vkh_a, 50_000_000)
  !verify_proof(forged, [Right(l1)], root)
}
