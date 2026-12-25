"use client";

import LoadingState from "@/components/LoadingState";
import { useLanguage } from "@/lib/language-context";
import { keepingText } from "@/lib/text/bar-keeping";

export default function Loading() {
  const { lang } = useLanguage();
  return <LoadingState label={keepingText[lang].loading} variant="page" />;
}
