import { Dimensions, Platform } from 'react-native';
import { columnWidth } from './column-width';

/** Width the tab screens are laid out in: the window, or the column on a wide web window. */
export function appWidth(): number {
  const { width } = Dimensions.get('window');
  return (Platform.OS === 'web' && columnWidth(width, 'tabs')) || width;
}
