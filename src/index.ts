import type { ExtensionAPI, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";

import { registerPasteImageCommand } from "./commands.js";
import { loadImageToolsConfig } from "./config.js";
import { DebugLogger } from "./debug-logger.js";
import { getErrorMessage } from "./errors.js";
import { assertImageWithinByteLimit } from "./image-size.js";
import { registerImagePasteKeybindings } from "./keybindings.js";
import type { ClipboardImage, PasteContext } from "./types.js";

const IMAGE_GLYPH = "\u{F021F}";
const IMAGE_LABEL = " Image Attached]";
const IMAGE_ATTACHMENT_INDICATOR = `[${IMAGE_GLYPH}${IMAGE_LABEL}`;
const IMAGE_PREVIEW_CUSTOM_TYPE = "pi-image-tools-preview";
const RECENT_IMAGE_ENV_VAR = "PI_IMAGE_TOOLS_RECENT_DIRS";
const RECENT_IMAGE_CACHE_DIR_ENV_VAR = "PI_IMAGE_TOOLS_RECENT_CACHE_DIR";

type ImagePayload = {
  type: "image";
  data: string;
  mimeType: string;
};

interface PendingImage extends ImagePayload {}

type ClipboardModule = typeof import("./clipboard.js");
type ImagePreviewModule = typeof import("./image-preview.js");
type InlineUserPreviewModule = typeof import("./inline-user-preview.js");
type RecentImagesModule = typeof import("./recent-images.js");

const lazyModules = new Map<string, Promise<unknown>>();
const imagePreviewDisplayRegistrations = new WeakSet<ExtensionAPI>();
const inlineUserPreviewRegistrations = new WeakSet<ExtensionAPI>();
const previewRegistrationPromises = new WeakMap<ExtensionAPI, Promise<void>>();

/**
 * Lazily import and cache a module by key. The factory uses a literal
 * `import("./path.js")` so TypeScript keeps full module-type inference; the
 * key retains a single in-flight promise per module across calls.
 */
function loadModule<T>(key: string, factory: () => Promise<T>): Promise<T> {
  const cached = lazyModules.get(key);
  if (cached !== undefined) {
    return cached as Promise<T>;
  }

  const promise = factory();
  lazyModules.set(key, promise);
  return promise;
}

async function ensureImagePreviewDisplayRegistered(
  pi: ExtensionAPI,
  logger: DebugLogger,
): Promise<ImagePreviewModule> {
  const module = await loadModule<ImagePreviewModule>("image-preview", () => import("./image-preview.js"));
  if (!imagePreviewDisplayRegistrations.has(pi)) {
    imagePreviewDisplayRegistrations.add(pi);
    module.registerImagePreviewDisplay(pi, { logger });
  }
  return module;
}

async function ensurePreviewRegistrations(pi: ExtensionAPI, logger: DebugLogger): Promise<void> {
  let registrationPromise = previewRegistrationPromises.get(pi);
  if (registrationPromise === undefined) {
    registrationPromise = (async () => {
      await ensureImagePreviewDisplayRegistered(pi, logger);

      if (!inlineUserPreviewRegistrations.has(pi)) {
        const module = await loadModule<InlineUserPreviewModule>("inline-user-preview", () => import("./inline-user-preview.js"));
        inlineUserPreviewRegistrations.add(pi);
        module.registerInlineUserImagePreview(pi, { logger });
      }
    })();
    previewRegistrationPromises.set(pi, registrationPromise);
  }

  await registrationPromise;
}

function imageToBase64(image: ClipboardImage): string {
  assertImageWithinByteLimit(image.bytes.length, "Image attachment");
  return Buffer.from(image.bytes).toString("base64");
}

export function handleImageInput(
  event: InputEvent,
  ctx: PasteContext,
  pendingImages: PendingImage[],
): InputEventResult {
  if (event.source === "extension" || pendingImages.length === 0) {
    return { action: "continue" };
  }

  let text = "";
  let cursor = 0;
  let markerCount = 0;
  const images: PendingImage[] = [];
  while (cursor < event.text.length) {
    const glyph = event.text.indexOf(IMAGE_GLYPH, cursor);
    if (glyph === -1) {
      break;
    }

    const hasBracket = event.text[glyph - 1] === "[";
    text += event.text.slice(cursor, hasBracket ? glyph - 1 : glyph);

    // Consume only the surviving prefix of the label. An edited marker still occupies its queue slot.
    cursor = glyph + IMAGE_GLYPH.length;
    let length = 0;
    while (length < IMAGE_LABEL.length && event.text[cursor + length] === IMAGE_LABEL[length]) {
      length++;
    }
    cursor += length;
    const image = pendingImages[markerCount++];
    if (image && hasBracket && length === IMAGE_LABEL.length) {
      images.push(image);
    }
  }

  // With missing or extra markers we cannot identify which of several images the user kept.
  if (pendingImages.length > 1 && markerCount !== pendingImages.length) {
    images.length = 0;
  }
  const dropped = pendingImages.length - images.length;
  pendingImages.length = 0;
  if (dropped > 0 && ctx.hasUI) {
    const count = dropped === 1 ? "1 image" : `${dropped} images`;
    ctx.ui.notify(`Skipped ${count} because attachment markers were edited or removed.`, "warning");
  }
  if (markerCount === 0) {
    return { action: "continue" };
  }

  text = (text + event.text.slice(cursor)).replace(/\n{3,}/g, "\n\n").trim();
  const attached = [...(event.images ?? []), ...images];
  if (!text && attached.length === 0) {
    return { action: "handled" };
  }
  return { action: "transform", text, images: attached };
}

async function cacheImageForRecentPicker(ctx: PasteContext, image: ClipboardImage): Promise<void> {
  try {
    const { persistImageToRecentCache } = await loadModule<RecentImagesModule>("recent-images", () => import("./recent-images.js"));
    persistImageToRecentCache(image);
  } catch (error) {
    if (ctx.hasUI) {
      ctx.ui.notify(
        `Image attached, but failed to cache for /paste-image recent: ${getErrorMessage(error)}`,
        "warning",
      );
    }
  }
}

function queueImageAttachment(
  ctx: PasteContext,
  pendingImages: PendingImage[],
  image: ClipboardImage,
  successMessage: string,
  options: { cacheForRecentPicker?: boolean } = {},
): void {
  pendingImages.push({
    type: "image",
    data: imageToBase64(image),
    mimeType: image.mimeType,
  });

  if (options.cacheForRecentPicker) {
    void cacheImageForRecentPicker(ctx, image);
  }

  if (!ctx.hasUI) {
    return;
  }

  ctx.ui.pasteToEditor(`${IMAGE_ATTACHMENT_INDICATOR} `);
  ctx.ui.notify(successMessage, "info");
}

function buildRecentImageEmptyStateMessage(
  searchedDirectories: readonly string[],
  cacheDirectory: string,
): string {
  const searched =
    searchedDirectories.length > 0
      ? searchedDirectories.join("; ")
      : "No directories configured";

  return [
    `No recent images found. Searched: ${searched}`,
    `Clipboard-pasted images are cached in: ${cacheDirectory}`,
    `Set ${RECENT_IMAGE_ENV_VAR} to a semicolon-separated list of directories to override defaults.`,
    `Set ${RECENT_IMAGE_CACHE_DIR_ENV_VAR} to customize the cache directory.`,
  ].join(" ");
}

async function showRecentSelectionPreview(
  pi: ExtensionAPI,
  image: ClipboardImage,
  cwd: string,
  logger: DebugLogger,
): Promise<void> {
  const { buildPreviewItems } = await ensureImagePreviewDisplayRegistered(pi, logger);
  const previewItems = await buildPreviewItems(
    [
      {
        type: "image",
        data: imageToBase64(image),
        mimeType: image.mimeType,
      },
    ],
    { cwd, logger },
  );

  if (previewItems.length === 0) {
    return;
  }

  const previewMessage = {
    customType: IMAGE_PREVIEW_CUSTOM_TYPE,
    content: "",
    display: true,
    details: { items: previewItems },
  };

  setTimeout(() => {
    pi.sendMessage(previewMessage, { triggerTurn: false });
  }, 0);
}

export default function imageToolsExtension(pi: ExtensionAPI): void {
  const config = loadImageToolsConfig();
  if (!config.enabled) {
    return;
  }
  const logger = DebugLogger.create(config);
  const pendingImages: PendingImage[] = [];

  logger.log("extension.initialize", {
    debug: config.debug,
    pasteImageShortcutsConfigured: config.shortcuts.pasteImage !== undefined,
  });

  pi.on("session_start", async (_event, ctx) => {
    try {
      const { setActiveTerminalImageSettingsCwd } = await import("./terminal-image-width.js");
      setActiveTerminalImageSettingsCwd(ctx.cwd);
      await ensurePreviewRegistrations(pi, logger);
    } catch (error) {
      logger.log("preview.lazy_registration_failed", { error: getErrorMessage(error) });
    }
  });

  const pasteImageFromClipboard = async (ctx: PasteContext): Promise<void> => {
    if (!ctx.hasUI) {
      return;
    }

    try {
      const { readClipboardImage } = await loadModule<ClipboardModule>("clipboard", () => import("./clipboard.js"));
      const image = await readClipboardImage();
      if (!image) {
        ctx.ui.notify("No image found in clipboard.", "warning");
        return;
      }

      queueImageAttachment(
        ctx,
        pendingImages,
        image,
        "Image attached from clipboard. Add your message, then send. A terminal preview will render after submit.",
        { cacheForRecentPicker: true },
      );
    } catch (error) {
      ctx.ui.notify(`Image paste failed: ${getErrorMessage(error)}`, "warning");
    }
  };

  const pasteImageFromRecent = async (ctx: PasteContext): Promise<void> => {
    if (!ctx.hasUI) {
      ctx.ui.notify("/paste-image recent requires interactive TUI mode.", "warning");
      return;
    }

    try {
      const {
        discoverRecentImages,
        formatRecentImageLabel,
        getRecentImageCacheDirectory,
        loadRecentImage,
      } = await loadModule<RecentImagesModule>("recent-images", () => import("./recent-images.js"));
      const discovery = discoverRecentImages();
      if (discovery.candidates.length === 0) {
        ctx.ui.notify(
          buildRecentImageEmptyStateMessage(
            discovery.searchedDirectories,
            getRecentImageCacheDirectory(),
          ),
          "warning",
        );
        return;
      }

      const options = discovery.candidates.map((candidate, index) => {
        const rank = String(index + 1).padStart(2, "0");
        return `${rank}. ${formatRecentImageLabel(candidate)}`;
      });

      const selectedOption = await ctx.ui.select("Select a recent image", options);
      if (!selectedOption) {
        return;
      }

      const selectedIndex = options.indexOf(selectedOption);
      if (selectedIndex === -1) {
        ctx.ui.notify("Selected image no longer exists in the recent list. Please retry.", "warning");
        return;
      }

      const selectedCandidate = discovery.candidates[selectedIndex];
      const selectedImage = loadRecentImage(selectedCandidate);

      void showRecentSelectionPreview(pi, selectedImage, ctx.cwd, logger).catch((error: unknown) => {
        ctx.ui.notify(`Could not render recent image preview: ${getErrorMessage(error)}`, "warning");
      });

      queueImageAttachment(
        ctx,
        pendingImages,
        selectedImage,
        `Recent image attached: ${selectedCandidate.name}. Add your message, then send. A terminal preview will render after submit.`,
      );
    } catch (error) {
      ctx.ui.notify(`Recent image picker failed: ${getErrorMessage(error)}`, "warning");
    }
  };

  pi.on("input", (event, ctx) => handleImageInput(event, ctx, pendingImages));

  registerImagePasteKeybindings(pi, pasteImageFromClipboard, { config, logger });
  registerPasteImageCommand(pi, {
    fromClipboard: pasteImageFromClipboard,
    fromRecent: pasteImageFromRecent,
  });
}
