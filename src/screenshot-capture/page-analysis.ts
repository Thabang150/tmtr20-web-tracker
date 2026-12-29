import { randomUUID } from 'node:crypto';
import type { ElementHandle, Page } from 'playwright';

export type PageMetrics = {
  scrollWidth: number;
  scrollHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  scrollY: number;
};

export type CaptureStyleHandles = {
  scrollStyle: ElementHandle<Node>;
  maskStyleId: string;
  maskAttribute: string;
  backupAttribute: string;
};

export async function measurePage(page: Page): Promise<PageMetrics> {
  return page.evaluate(() => ({
    scrollWidth: Math.max(
      document.documentElement.scrollWidth,
      document.body?.scrollWidth ?? 0,
      window.innerWidth,
    ),
    scrollHeight: Math.max(
      document.documentElement.scrollHeight,
      document.body?.scrollHeight ?? 0,
      window.innerHeight,
    ),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    scrollY: window.scrollY,
  }));
}

export async function scrollToY(page: Page, y: number): Promise<number> {
  return page.evaluate((targetY) => {
    window.scrollTo(0, targetY);
    return window.scrollY;
  }, y);
}

export async function waitForFonts(page: Page, timeoutMs: number): Promise<boolean> {
  return waitBounded(page.evaluate(() => document.fonts?.ready.then(() => true) ?? Promise.resolve(true)), timeoutMs);
}

export async function waitForVisibleImages(page: Page, timeoutMs: number): Promise<boolean> {
  const images = page.evaluate(async () => {
    const visibleImages = Array.from(document.images).filter((image) => {
      const rect = image.getBoundingClientRect();
      return rect.bottom >= -100 && rect.top <= window.innerHeight + 100;
    });
    await Promise.all(visibleImages.map((image) => image.decode().catch(() => undefined)));
    return true;
  });
  return waitBounded(images, timeoutMs);
}

export async function installCaptureStyles(page: Page): Promise<CaptureStyleHandles> {
  const nonce = randomUUID().replaceAll('-', '');
  const maskAttribute = `data-shotlab-${nonce}`;
  const backupAttribute = `data-shotlab-original-${nonce}`;
  const maskStyleId = `shotlab-mask-${nonce}`;
  const scrollStyle = await page.addStyleTag({
    content: 'html { scroll-behavior: auto !important; }',
  });

  await page.evaluate(({ styleId, attribute }) => {
    const style = document.createElement('style');
    style.id = styleId;
    style.textContent = `[${attribute}="hide"] { visibility: hidden !important; }`;
    document.head.append(style);
  }, { styleId: maskStyleId, attribute: maskAttribute });

  return { scrollStyle, maskStyleId, maskAttribute, backupAttribute };
}

export async function updateOverlayMask(page: Page, handles: CaptureStyleHandles): Promise<number> {
  return page.evaluate(({ maskAttribute, backupAttribute }) => {
    let maskedCount = 0;
    const candidates = Array.from(document.querySelectorAll<HTMLElement>('*')).slice(0, 10_000);
    for (const element of candidates) {
      const style = getComputedStyle(element);
      if (style.position !== 'fixed' && style.position !== 'sticky') continue;

      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;

      if (!element.hasAttribute(backupAttribute)) {
        const previousValue = element.getAttribute(maskAttribute);
        element.setAttribute(backupAttribute, previousValue === null ? 'N' : `V${previousValue}`);
      }

      let shouldHide = style.position === 'fixed';
      if (style.position === 'sticky' && window.scrollY > 0) {
        const topInset = Number.parseFloat(style.top);
        const bottomInset = Number.parseFloat(style.bottom);
        const pinnedToTop = Number.isFinite(topInset) && Math.abs(rect.top - topInset) <= 2;
        const pinnedToBottom = Number.isFinite(bottomInset) &&
          Math.abs(window.innerHeight - rect.bottom - bottomInset) <= 2;
        shouldHide = pinnedToTop || pinnedToBottom;
      }

      if (shouldHide) {
        element.setAttribute(maskAttribute, 'hide');
        maskedCount += 1;
      } else {
        element.removeAttribute(maskAttribute);
      }
    }
    return maskedCount;
  }, {
    maskAttribute: handles.maskAttribute,
    backupAttribute: handles.backupAttribute,
  });
}

export async function restoreCaptureStyles(page: Page, handles: CaptureStyleHandles): Promise<void> {
  if (!page.isClosed()) {
    await page.evaluate(({ styleId, maskAttribute, backupAttribute }) => {
      document.getElementById(styleId)?.remove();
      const backupSelector = `[${backupAttribute}]`;
      for (const element of document.querySelectorAll(backupSelector)) {
        const previousValue = element.getAttribute(backupAttribute) ?? 'N';
        if (previousValue === 'N') element.removeAttribute(maskAttribute);
        else element.setAttribute(maskAttribute, previousValue.slice(1));
        element.removeAttribute(backupAttribute);
      }
    }, {
      styleId: handles.maskStyleId,
      maskAttribute: handles.maskAttribute,
      backupAttribute: handles.backupAttribute,
    });
  }
  await handles.scrollStyle.evaluate((style) => style.parentNode?.removeChild(style));
}

async function waitBounded(promise: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
