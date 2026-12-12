import {
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  ImageNormalizer,
  ImageNormalizationError,
  MAX_PROCESSING_BYTES,
  assertValidGif,
  assertValidGifFile,
  prepareGifInput,
} from "../src/index.js";
import { encodedGif, gifContainer, withGifComment } from "./support/gif.js";
import { encodedWebp } from "./support/webp.js";

const contexts: { directory: string; normalizer: ImageNormalizer }[] = [];
afterEach(async () => {
  for (const { directory, normalizer } of contexts.splice(0)) {
    await normalizer.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

/** 每项测试使用独占目录，检查失败后源文件和已有目标仍完整。 */
async function context() {
  const directory = await mkdtemp(join(tmpdir(), "image-api-"));
  const normalizer = new ImageNormalizer();
  contexts.push({ directory, normalizer });
  const inputPath = join(directory, "input.webp");
  const outputPath = join(directory, "output.webp");
  const bytes = await encodedWebp(8, 8);
  await writeFile(inputPath, bytes);
  return { directory, normalizer, inputPath, outputPath, bytes };
}

it("预检只接受完整 GIF 后的零填充，原始字节预算和压缩校验仍生效", () => {
  const gif = gifContainer();
  const padded = Buffer.concat([gif, Buffer.alloc(335)]);
  const input = prepareGifInput(padded, { validateCompression: true });
  expect(input.bytes).toEqual(gif);
  expect(input.bytes.buffer).toBe(padded.buffer);
  expect(input.dimensions).toEqual(assertValidGif(gif));
  expect(() => assertValidGif(padded)).toThrow();
  expect(() => prepareGifInput(padded, { maxBytes: gif.length })).toThrow(
    expect.objectContaining({ code: "TOO_LARGE" }),
  );
  for (const bad of [
    Buffer.alloc(32),
    Buffer.concat([gif, Buffer.from([0, 1, 0])]),
    Buffer.concat([gif, gif, Buffer.alloc(1)]),
    Buffer.concat([gif.subarray(0, -1), Buffer.alloc(335)]),
    Buffer.concat([gifContainer(2, 2), Buffer.alloc(335)]),
  ]) {
    expect(() => prepareGifInput(bad, { validateCompression: true })).toThrow();
  }
});

it.each([
  [4, 335, false],
  [300, 3597, false],
  [4, 3597, true],
  [300, 335, true],
])(
  "边长 %i 的 GIF 尾部补 %i 个零仍得到相同清洗结果（末帧后注释 %s）",
  async (width, padding, comment) => {
    const { normalizer, directory } = await context();
    const inputPath = join(directory, "input.gif");
    const outputPath = join(directory, "output.gif");
    const original = await encodedGif({ width, height: width });
    const gif = comment ? withGifComment(original) : original;
    await writeFile(inputPath, gif);
    const clean = await normalizer.normalize({
      inputPath,
      outputPath,
      format: "gif",
    });
    const padded = Buffer.concat([gif, Buffer.alloc(padding)]);
    await writeFile(inputPath, padded);
    await expect(assertValidGifFile(inputPath)).rejects.toThrow();
    const result = await normalizer.normalize({
      inputPath,
      outputPath: outputPath + ".second",
      format: "gif",
    });
    expect(result.sha256).toBe(clean.sha256);
    expect(
      (await readFile(result.outputPath)).includes(
        Buffer.from("trailing-comment"),
      ),
    ).toBe(false);
    expect(
      await assertValidGifFile(result.outputPath, {
        validateCompression: true,
      }),
    ).toEqual(assertValidGif(gif));
    expect(await readFile(inputPath)).toEqual(padded);
  },
);

it("高级入口使用固定错误类型拒绝源文件覆盖，并保留原始内容", async () => {
  const { normalizer, inputPath, bytes } = await context();
  await expect(
    normalizer.normalize({ inputPath, outputPath: inputPath, format: "webp" }),
  ).rejects.toBeInstanceOf(ImageNormalizationError);
  expect(await readFile(inputPath)).toEqual(bytes);
});

it("输出路径已存在时失败，不覆盖调用方文件", async () => {
  const { normalizer, inputPath, outputPath } = await context();
  await writeFile(outputPath, "retain this file");
  await expect(
    normalizer.normalize({ inputPath, outputPath, format: "webp" }),
  ).rejects.toMatchObject({ code: "INVALID_IMAGE" });
  expect(await readFile(outputPath, "utf8")).toBe("retain this file");
});

it("超限输入在解码前拒绝，静态图也受输入技术预算限制", async () => {
  const { normalizer, inputPath, outputPath } = await context();
  await truncate(inputPath, MAX_PROCESSING_BYTES + 1);
  await expect(
    normalizer.normalize({ inputPath, outputPath, format: "webp" }),
  ).rejects.toMatchObject({ code: "TOO_LARGE" });
  await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("拒绝符号链接输入", async () => {
  const { normalizer, directory, inputPath, outputPath } = await context();
  const linked = join(directory, "link.webp");
  await symlink(inputPath, linked);
  await expect(
    normalizer.normalize({ inputPath: linked, outputPath, format: "webp" }),
  ).rejects.toMatchObject({ code: "INVALID_IMAGE" });
});

it("停止后不接受新任务，不产生输出", async () => {
  const { normalizer, inputPath, outputPath } = await context();
  await normalizer.start();
  await normalizer.stop();
  await expect(
    normalizer.normalize({ inputPath, outputPath, format: "webp" }),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
});
