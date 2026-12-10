//// Winternitz one-time signatures, w = 16, over blake2b-256.
////
//// The same algorithm, written the same way, as `onchain/pebble/src/wots.pebble`:
//// see that file for what a key, a signature and the checksum are.

use aiken/builtin.{
  and_bytearray, append_bytearray, blake2b_256, count_set_bits, index_bytearray,
  replicate_byte, slice_bytearray,
}

/// blake2b_256 applied ( 15 - d ) times to x, for a digit d in 0..15.
///
/// The hashes are written out and the digit only picks the path, with four
/// comparisons: 15 - d = 8 a + 4 b + 2 c + e, and each level of the tree
/// applies its 8, 4, 2 or 1 hashes or does not.
pub fn walk(d: Int, x: ByteArray) -> ByteArray {
  if d < 8 {
    blake2b_256(
      blake2b_256(
        blake2b_256(
          blake2b_256(
            blake2b_256(
              blake2b_256(
                blake2b_256(
                  blake2b_256(
                    if d < 4 {
                      blake2b_256(
                        blake2b_256(
                          blake2b_256(
                            blake2b_256(
                              if d < 2 {
                                blake2b_256(
                                  blake2b_256(
                                    if d < 1 {
                                      blake2b_256(x)
                                    } else {
                                      x
                                    },
                                  ),
                                )
                              } else {
                                if d < 3 {
                                  blake2b_256(x)
                                } else {
                                  x
                                }
                              },
                            ),
                          ),
                        ),
                      )
                    } else {
                      if d < 6 {
                        blake2b_256(
                          blake2b_256(
                            if d < 5 {
                              blake2b_256(x)
                            } else {
                              x
                            },
                          ),
                        )
                      } else {
                        if d < 7 {
                          blake2b_256(x)
                        } else {
                          x
                        }
                      }
                    },
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    )
  } else {
    if d < 12 {
      blake2b_256(
        blake2b_256(
          blake2b_256(
            blake2b_256(
              if d < 10 {
                blake2b_256(
                  blake2b_256(
                    if d < 9 {
                      blake2b_256(x)
                    } else {
                      x
                    },
                  ),
                )
              } else {
                if d < 11 {
                  blake2b_256(x)
                } else {
                  x
                }
              },
            ),
          ),
        ),
      )
    } else {
      if d < 14 {
        blake2b_256(
          blake2b_256(
            if d < 13 {
              blake2b_256(x)
            } else {
              x
            },
          ),
        )
      } else {
        if d < 15 {
          blake2b_256(x)
        } else {
          x
        }
      }
    }
  }
}

/// How many of the bits that `mask` selects in every byte are set in `msg`.
fn ones(msg: ByteArray, mask: Int) -> Int {
  count_set_bits(and_bytearray(False, msg, replicate_byte(32, mask)))
}

/// The sum of the 64 hex digits of a 32-byte string: the count of set bits at
/// each of the four positions of a digit, weighted.
pub fn digit_sum(msg: ByteArray) -> Int {
  ones(msg, 0x11) + 2 * ones(msg, 0x22) + 4 * ones(msg, 0x44) + 8 * ones(
    msg,
    0x88,
  )
}

/// The ends of the 64 chains of the message digits, from byte `i` of the
/// digest on, appended to `ends`: one byte of the digest is two digits.
fn message_chains(
  msg: ByteArray,
  sig: ByteArray,
  i: Int,
  ends: ByteArray,
) -> ByteArray {
  if i < 32 {
    let b = index_bytearray(msg, i)
    let at = i * 64
    message_chains(
      msg,
      sig,
      i + 1,
      ends
        |> append_bytearray(walk(b / 16, slice_bytearray(at, 32, sig)))
        |> append_bytearray(walk(b % 16, slice_bytearray(at + 32, 32, sig))),
    )
  } else {
    ends
  }
}

/// True if `sig` is the signature of the 32-byte digest `msg` by the key
/// whose hash is `key_hash`.
///
/// `sig` is not checked to be 2144 bytes: a shorter one leaves some chain end
/// shorter than 32 bytes, and then the ends cannot hash to `key_hash`; bytes
/// past 2144 are never read.
pub fn verify(key_hash: ByteArray, msg: ByteArray, sig: ByteArray) -> Bool {
  // 64 * 15 - digit_sum: at most 960, three hex digits
  let checksum = 960 - digit_sum(msg)
  let ends = message_chains(msg, sig, 0, #"")
    |> append_bytearray(walk(checksum / 256, slice_bytearray(2048, 32, sig)))
    |> append_bytearray(
        walk(checksum / 16 % 16, slice_bytearray(2080, 32, sig)),
      )
    |> append_bytearray(walk(checksum % 16, slice_bytearray(2112, 32, sig)))
  blake2b_256(ends) == key_hash
}
