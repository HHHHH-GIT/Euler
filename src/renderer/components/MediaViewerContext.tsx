import React, { createContext, useContext, useEffect, useState } from "react";
import { ExternalLink, FolderOpen, ZoomIn, ZoomOut, X } from "lucide-react";

export interface LightboxImage {
  dataUrl: string;
  label?: string;
  path?: string;
  mimeType?: string;
}

export interface MediaActionsContextValue {
  openFileLink: (href: string, baseCwd?: string) => void;
  openImageLightbox: (image: LightboxImage) => void;
}

const defaultActions: MediaActionsContextValue = {
  openFileLink: () => {},
  openImageLightbox: () => {},
};

export const MediaActionsContext = createContext<MediaActionsContextValue>(defaultActions);

export function useMediaActions(): MediaActionsContextValue {
  return useContext(MediaActionsContext);
}

export function ImageLightboxModal({
  image,
  onClose,
}: {
  image: LightboxImage | null;
  onClose: () => void;
}) {
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    setZoomed(false);
  }, [image?.dataUrl]);

  useEffect(() => {
    if (!image) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [image, onClose]);

  if (!image) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="图片放大预览"
      className="fixed inset-0 z-[100] flex flex-col bg-black/80 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Top Floating Bar */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 px-4 text-white/90">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13.5px] font-medium" title={image.path || image.label}>
            {image.label || (image.path ? image.path.split(/[\\/]/).pop() : "图片预览")}
          </span>
          {image.mimeType && (
            <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 font-mono-code text-[11.5px] text-white/75">
              {image.mimeType.replace(/^image\//, "")}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setZoomed((v) => !v)}
            title={zoomed ? "适应屏幕" : "放大查看"}
            className="rounded-lg p-2 text-white/80 hover:bg-white/15 hover:text-white"
          >
            {zoomed ? <ZoomOut className="h-4 w-4" /> : <ZoomIn className="h-4 w-4" />}
          </button>
          {image.path && (
            <>
              <button
                type="button"
                onClick={() => void window.piDesktop.revealInExplorer(image.path!)}
                title="在资源管理器中打开"
                className="rounded-lg p-2 text-white/80 hover:bg-white/15 hover:text-white"
              >
                <FolderOpen className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => void window.piDesktop.openPathWithDefaultApp(image.path!)}
                title="使用默认应用打开"
                className="rounded-lg p-2 text-white/80 hover:bg-white/15 hover:text-white"
              >
                <ExternalLink className="h-4 w-4" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onClose}
            title="关闭预览 (Esc)"
            className="ml-1 rounded-lg p-2 text-white/80 hover:bg-white/15 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Centered Image Stage */}
      <div
        className={`flex min-h-0 flex-1 items-center justify-center p-4 ${
          zoomed ? "overflow-auto" : "overflow-hidden"
        }`}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <img
          src={image.dataUrl}
          alt={image.label || "图片预览"}
          onClick={() => setZoomed((v) => !v)}
          className={`rounded-lg shadow-2xl select-none ${
            zoomed
              ? "max-w-none cursor-zoom-out"
              : "max-h-[84vh] max-w-[90vw] object-contain cursor-zoom-in"
          }`}
        />
      </div>
    </div>
  );
}
