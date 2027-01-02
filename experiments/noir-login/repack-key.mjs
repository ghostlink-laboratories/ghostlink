// node repack-key.mjs <in.pkp> <out.pkp> [level]: same key, packed with zstd instead of xz. The 21-byte header is kept.
import { readFileSync, writeFileSync } from "node:fs"; import { execFileSync } from "node:child_process"; import { zstdCompressSync, zstdDecompressSync, constants } from "node:zlib";
const [i, o, l = "19"] = process.argv.slice(2), d = readFileSync(i);
const raw = execFileSync("python", ["-I", "-c", "import sys,lzma;sys.stdout.buffer.write(lzma.decompress(sys.stdin.buffer.read()))"], { input: d.subarray(21), maxBuffer: 1 << 28 });
const z = zstdCompressSync(raw, { pledgedSrcSize: raw.length, params: { [constants.ZSTD_c_compressionLevel]: +l } });
if (!zstdDecompressSync(z).equals(raw)) throw new Error("not the same key"); writeFileSync(o, Buffer.concat([d.subarray(0, 21), z])); console.log(o, d.length, "->", z.length + 21);
