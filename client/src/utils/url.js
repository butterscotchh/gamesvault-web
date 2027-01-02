const SAFE_DATA_IMAGE_REGEX =
  /^data:image\/(jpeg|jpg|png|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/=\s]+$/i;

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
  if (SAFE_DATA_IMAGE_REGEX.test(value)) return true;
  if (value.startsWith('/api/uploads/')) return true;
  if (value.startsWith('blob:')) return true;
  return isSafeExternalUrl(value);
};

export const resolveImageUrl = (value) => {
  if (!value || typeof value !== 'string') return '';
  if (value.startsWith('/api/uploads/')) {
    const apiBase = import.meta.env.VITE_API_URL || '/api';
    try {
      const origin = new URL(apiBase, window.location.origin).origin;
      return `${origin}${value}`;
    } catch {
      return value;
    }
  }
  return value;
};
