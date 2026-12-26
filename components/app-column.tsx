import { useSegments } from 'expo-router';
import React from 'react';
import {
  Platform,
  useWindowDimensions,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { columnWidth } from '../lib/utils/column-width';

type Props = { children: React.ReactNode; style?: StyleProp<ViewStyle> };

function WebColumn({ children, style }: Props) {
  const { width } = useWindowDimensions();
  const segments = useSegments();
  const maxWidth = columnWidth(width, segments[0]);
  return (
    <View style={[style, maxWidth !== null && { width: '100%', maxWidth, alignSelf: 'center' }]}>
      {children}
    </View>
  );
}

/**
 * Holds every screen. On a wide web window it is a centred column, so forms and
 * cards don't stretch across the monitor (#1205). A plain View on phones.
 */
export const AppColumn = Platform.OS === 'web' ? WebColumn : View;
