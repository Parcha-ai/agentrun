import { renderWrappedCard, type WrappedCardRenderOptions } from "@parcha/agentrun-wrapped/wall";

/** The renderer package's player contract. This local adapter is replaced by one import when the package exports it. */
export type WrappedCardPlayer = {
  ready: Promise<void>;
  enter(): Promise<void>;
  exit(): Promise<void>;
  pause(): void;
  resume(): void;
  destroy(): void;
};

export type WrappedCardPlayerFactory = (
  canvas: HTMLCanvasElement,
  options: WrappedCardRenderOptions,
  settings?: { reducedMotion?: boolean },
) => WrappedCardPlayer;

/**
 * Draw one still card into the live canvas. The renderer package will provide the animated implementation
 * under this exact shape; keeping the adapter here means the story does not need an image-data URL seam.
 */
export const createWrappedCardPlayer: WrappedCardPlayerFactory = (canvas, options) => {
  const ready = renderWrappedCard(canvas, options).then(() => undefined);
  return {
    ready,
    async enter() { await ready; },
    async exit() { await ready; },
    pause() {},
    resume() {},
    destroy() {
      const context = canvas.getContext("2d");
      context?.clearRect(0, 0, canvas.width, canvas.height);
    },
  };
};

export function canvasPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("the card could not be encoded as a PNG")), "image/png");
  });
}

export async function downloadCanvasPng(canvas: HTMLCanvasElement, name: string): Promise<void> {
  const blob = await canvasPng(canvas);
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.click();
  URL.revokeObjectURL(href);
}

export async function canvasShareFile(canvas: HTMLCanvasElement, name: string): Promise<File> {
  return new File([await canvasPng(canvas)], name, { type: "image/png" });
}
