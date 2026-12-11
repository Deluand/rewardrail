//// Compact anti-double-claim bitmap backed by Plutus V3 native bitwise OR
//// (`bytearray.or_bytes`) and MSB-first bit indexing (`bytearray.test_bit`).
////
//// Bit `index` lives at byte `index / 8`, bit position `7 - (index % 8)`
//// (i.e. mask `128 >> (index % 8)`). Unallocated bytes beyond `length(bitmap)`
//// are implicitly `0` (unclaimed).

use aiken/builtin
use aiken/math
use aiken/primitive/bytearray

/// Maximum supported leaf index per campaign UTxO (2,048 claims = 256 bytes).
pub const max_claim_index: Int = 2047

/// Returns `True` iff leaf `index` has already been marked claimed in `bitmap`.
pub fn is_claimed(bitmap: ByteArray, index: Int) -> Bool {
  if index < 0 || index > max_claim_index {
    False
  } else {
    let byte_ix = index / 8
    if byte_ix >= bytearray.length(bitmap) {
      False
    } else {
      bytearray.test_bit(bitmap, index)
    }
  }
}

/// Returns a new bitmap with bit `index` set to `1`, zero-padding on the right
/// if `bitmap` is shorter than `index / 8 + 1` bytes.
pub fn set_claimed(bitmap: ByteArray, index: Int) -> ByteArray {
  expect index >= 0 && index <= max_claim_index
  let byte_ix = index / 8
  let bit_mask = math.pow2(7 - index % 8)
  let mask =
    bytearray.concat(
      bytearray.replicate(byte_ix, 0),
      builtin.cons_bytearray(bit_mask, #""),
    )
  bytearray.or_bytes(bitmap, mask, True)
}

// --------------------------------- TESTS --------------------------------------

test empty_bitmap_has_no_claims() {
  !is_claimed(#"", 0) && !is_claimed(#"", 7) && !is_claimed(#"", 100)
}

test set_and_check_first_bit() {
  let b = set_claimed(#"", 0)
  b == #"80" && is_claimed(b, 0) && !is_claimed(b, 1)
}

test set_and_check_across_bytes() {
  let b1 = set_claimed(#"", 0)
  let b2 = set_claimed(b1, 9)
  let b3 = set_claimed(b2, 7)
  b3 == #"8140" && is_claimed(b3, 0) && is_claimed(b3, 7) && is_claimed(b3, 9) && !is_claimed(
    b3,
    8,
  )
}

test setting_same_bit_is_idempotent() {
  let b1 = set_claimed(#"", 5)
  let b2 = set_claimed(b1, 5)
  b1 == b2
}
