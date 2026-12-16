import { createContext, type ComponentChildren } from 'preact';
import { useContext, useMemo } from 'preact/hooks';
import { getMessages, type I18nDictionary } from '../i18n/dictionary';
import { DEFAULT_LOCALE, type SupportedLocale } from '../i18n/locale';

export interface I18nContextValue {
  readonly locale: SupportedLocale;
  readonly t: I18nDictionary;
}

export const I18nContext = createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  t: getMessages(DEFAULT_LOCALE),
});

export function I18nProvider(props: {
  readonly locale: SupportedLocale;
  readonly children: ComponentChildren;
}) {
  const value = useMemo<I18nContextValue>(
    () => ({
      locale: props.locale,
      t: getMessages(props.locale),
    }),
    [props.locale],
  );
  return <I18nContext.Provider value={value}>{props.children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
