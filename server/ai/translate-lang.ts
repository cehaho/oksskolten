import { getSetting } from '../db/settings.js'
import { DEFAULT_LANGUAGE } from '../../shared/lang.js'

/** The language articles are translated into, which can differ from the interface language. */
export function getTranslateTargetLang(): string {
  return getSetting('translate.target_lang') || getSetting('general.language') || DEFAULT_LANGUAGE
}
