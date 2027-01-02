export const isSafeExternalUrl = (value) => {
  if (!value || typeof value !== 'string' || value === '#') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

export const isSafeImageSrc = (value) => {
  if (!value || typeof value !== 'string') return false;
  if (value.startsWith('/api/uploads/')) return true;
  if (value.startsWith('blob:')) return true;
  return isSafeExternalUrl(value);
};
