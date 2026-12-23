/**
 * Props for a chat composer's multiline TextInput on web.
 *
 * react-native-web renders a multiline TextInput as a <textarea> and passes
 * `rows` only when it is given; without it the browser's default of two rows
 * applies. The composer then opens two lines tall, and the paperclip, emoji
 * and send buttons, aligned to the row's bottom so they follow the last line
 * of a long message, sit under the placeholder instead of beside it (#1217).
 * One row on web; native ignores `rows` and grows the field as before.
 */
import { Platform, type TextInputProps } from 'react-native';

export const COMPOSER_WEB_ROWS: Partial<TextInputProps> =
  Platform.OS === 'web' ? ({ rows: 1 } as unknown as Partial<TextInputProps>) : {};
