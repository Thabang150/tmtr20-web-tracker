import { stat, unlink } from 'node:fs/promises';
import sharp from 'sharp';

export type CaptureTileFile = {
  path: string;
  scrollY: number;
  width: number;
  height: number;
};

export async function stitchCaptures(
  captures: CaptureTileFile[],
  outputPath: string,
  width: number,
  height: number,
  maxOutputBytes: number,
): Promise<{ width: number; height: number; bytes: number }> {
  if (captures.length === 0 || width < 1 || height < 1) {
    throw new Error('STITCH_INPUT_INVALID');
  }

  const overlays: Array<{ input: string | Buffer; left: number; top: number }> = [];
  for (const capture of captures) {
    const metadata = await sharp(capture.path).metadata();
    if (!metadata.width || !metadata.height || metadata.width !== width || metadata.height !== capture.height) {
      throw new Error('STITCH_TILE_INVALID');
    }

    const top = Math.max(0, Math.round(capture.scrollY));
    const visibleHeight = Math.min(metadata.height, height - top);
    if (visibleHeight <= 0) continue;

    const input = visibleHeight === metadata.height
      ? capture.path
      : await sharp(capture.path)
        .extract({ left: 0, top: 0, width: metadata.width, height: visibleHeight })
        .toBuffer();
    overlays.push({ input, left: 0, top });
  }

  await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .composite(overlays)
    .jpeg({ quality: 86, mozjpeg: true })
    .toFile(outputPath);

  const output = await stat(outputPath);
  if (output.size > maxOutputBytes) {
    await unlink(outputPath);
    throw new Error('STITCH_OUTPUT_TOO_LARGE');
  }

  return { width, height, bytes: output.size };
}
