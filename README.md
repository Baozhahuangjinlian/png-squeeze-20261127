# PNG squeeze — 27 November 2026

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Baozhahuangjinlian/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Baozhahuangjinlian/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A make.fun bounty entry for [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127):
one program that losslessly re-encodes each 1280×720 RGBA screenshot as the
smallest PNG it can.

## What `main.ts` does

Runs as `node /bot/main.ts` on Node 22, built-ins only, deterministic — two
runs write byte-identical files. For each of the 8 instances it:

- Decodes the stored input PNG to RGBA with its own decoder.
- Analyses the picture: opaque? all grey? at most 256 colours? a single
  fully-transparent value usable as a tRNS key?
- Tries the exact forms the picture allows — palette (colour type 3, in
  count order and in luminance order), grey / grey+alpha, RGB with a tRNS
  key, RGBA — and screens each one's filter choices (fixed filters, the
  minimum-sum and fewest-pairs heuristics, and brute force: every row's five
  filters really compressed) at zlib level 6.
- Re-compresses the winner at zlib level 9 over the useful strategies, and
  with a from-scratch optimal-parsing deflate (shortest-path LZ77 parsing
  against dynamic Huffman costs, three passes, dynamic-Huffman blocks), and
  keeps the smallest finished stream.

Only the chunks the contest reads are written (IHDR / PLTE / tRNS / IDAT /
IEND), bit depth 8, not interlaced, one zlib stream — and every pixel's RGBA
decodes exactly, including a fully transparent pixel's colour.

## Practice-set result

Scored with the kit's scorer on the practice set: **726,707** (passed 1,
answered 8/8), against the house baseline fixed-paeth 1.0.0's 420,399 and the
scale compressor's 666,661.

| instance | theme | bytes | points |
|----------|-------|-------|--------|
| i001 | flat | 12,198 | 733.0 |
| i002 | rich | 49,803 | 730.3 |
| i003 | alpha | 98,908 | 722.2 |
| i004 | grey | 99,872 | 730.9 |
| i005 | flat | 16,552 | 742.3 |
| i006 | rich | 170,724 | 719.1 |
| i007 | alpha | 60,057 | 710.5 |
| i008 | grey | 24,447 | 725.3 |

Full set runs in ~33 s locally (budget 60 s).

## License

MIT — see `LICENSE`.
