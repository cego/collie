export const urlScheme = (url: string) => {
  try {
    return new URL(url).protocol;
  } catch {
    return null;
  }
};

export const isWebUrl = (url: string) => {
  const scheme = urlScheme(url);
  return scheme === "http:" || scheme === "https:";
};
