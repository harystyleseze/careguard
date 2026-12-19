"use client";

import { useCallback, useState } from "react";
import { copyText } from "../lib/clipboard";

export function useCopyToClipboard() {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [toastFallback, setToastFallback] = useState<string | undefined>(undefined);

  const handleCopy = useCallback(async (text: string, id: string) => {
    const result = await copyText(text);
    if (result === "ok" || result === "fallback") {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 2000);
      return;
    }
    setToastMsg("Couldn't copy. Press Ctrl+C.");
    setToastFallback(text);
  }, []);

  const dismissToast = useCallback(() => {
    setToastMsg(null);
    setToastFallback(undefined);
  }, []);

  return {
    copiedId,
    toastMsg,
    setToastMsg,
    toastFallback,
    setToastFallback,
    handleCopy,
    dismissToast,
  };
}
