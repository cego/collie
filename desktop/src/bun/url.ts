import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";

const WEB_FORM = /^https?:\/\//i;

const isUnsafeChar = (char: string) => {
  const code = Option.getOrUndefined(Str.charCodeAt(0)(char)) ?? 0x7f;
  return code <= 0x20 || code === 0x7f || !Str.hasNonWhitespace(char);
};

const hasControlOrSpace = (url: string) => Arr.some(Str.split(url, ""), isUnsafeChar);

export const urlScheme = (url: string) => {
  try {
    return new URL(url).protocol;
  } catch {
    return null;
  }
};

export const webUrl = (url: string) => {
  if (hasControlOrSpace(url) || !WEB_FORM.test(url)) {
    return null;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
};

export const isWebUrl = (url: string) => webUrl(url) !== null;
