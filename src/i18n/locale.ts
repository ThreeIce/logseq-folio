export type SupportedLocale = 'en' | 'zh-CN';

export const DEFAULT_LOCALE: SupportedLocale = 'en';

export function resolveLocale(preferredLanguage: unknown): SupportedLocale {
  if (typeof preferredLanguage !== 'string') {
    return DEFAULT_LOCALE;
  }
  const normalized = preferredLanguage.trim().toLowerCase().replaceAll('_', '-');
  if (normalized.length === 0) {
    return DEFAULT_LOCALE;
  }
  const subtags = normalized.split('-').filter((part) => part.length > 0);
  if (subtags[0] !== 'zh') {
    return DEFAULT_LOCALE;
  }
  if (subtags.length === 1) {
    return 'zh-CN';
  }
  const rest = subtags.slice(1);
  if (
    rest.includes('hant') ||
    rest.includes('tw') ||
    rest.includes('hk') ||
    rest.includes('mo')
  ) {
    return DEFAULT_LOCALE;
  }
  if (rest.includes('hans') || rest.includes('cn') || rest.includes('sg')) {
    return 'zh-CN';
  }
  return DEFAULT_LOCALE;
}
