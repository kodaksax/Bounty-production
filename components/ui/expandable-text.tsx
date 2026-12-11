import * as React from 'react';
import { Pressable, StyleProp, Text, TextStyle } from 'react-native';

/**
 * Long text shown a few lines at a time, with "Read more" / "Show less".
 * Used for a helper's offer message, which can now be up to 1,000
 * characters (#1078), so a poster never has to guess the rest.
 *
 * Whether to offer the toggle is decided from the text itself (length and
 * line breaks), not from onTextLayout, which react-native-web never fires:
 * the same text gets the same control on phones and on the web.
 */
export function ExpandableText({
  text,
  numberOfLines = 6,
  collapseAfterChars = 260,
  style,
  toggleStyle,
  testID,
}: {
  text: string;
  /** Lines shown while collapsed. */
  numberOfLines?: number;
  /** Texts shorter than this (and with fewer line breaks than numberOfLines) are shown whole. */
  collapseAfterChars?: number;
  style?: StyleProp<TextStyle>;
  toggleStyle?: StyleProp<TextStyle>;
  testID?: string;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const lineBreaks = (text.match(/\n/g) ?? []).length;
  const long = text.length > collapseAfterChars || lineBreaks >= numberOfLines;

  return (
    <>
      <Text style={style} numberOfLines={long && !expanded ? numberOfLines : undefined} testID={testID}>
        {text}
      </Text>
      {long ? (
        <Pressable
          onPress={() => setExpanded((v) => !v)}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={expanded ? 'Show less of the message' : 'Read the whole message'}
          hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
          style={{ alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' }}
          testID={testID ? `${testID}-toggle` : undefined}
        >
          <Text style={[{ fontSize: 16, fontWeight: '700' }, toggleStyle]}>{expanded ? 'Show less' : 'Read more'}</Text>
        </Pressable>
      ) : null}
    </>
  );
}
