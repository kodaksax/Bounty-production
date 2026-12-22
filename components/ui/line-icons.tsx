/**
 * The few outline icons the cancel-response and dispute screens use, drawn
 * with MaterialIcons like the rest of the app.
 *
 * Those two screens imported named icons from the lucide-react-native package
 * root. Metro doesn't tree-shake, so that one import shipped all ~1,600 lucide
 * icons on every platform, and gave the money screens a second icon style
 * (#1223). The names and the { size, color } props are kept so the screens
 * only change their import.
 */
import { MaterialIcons } from '@expo/vector-icons';
import React from 'react';

type IconProps = { size?: number; color?: string };
type GlyphName = React.ComponentProps<typeof MaterialIcons>['name'];

function lineIcon(glyph: GlyphName, displayName: string) {
  const Icon = ({ size = 24, color }: IconProps) => (
    <MaterialIcons name={glyph} size={size} color={color} accessibilityElementsHidden importantForAccessibility="no" />
  );
  Icon.displayName = displayName;
  return Icon;
}

export const AlertCircle = lineIcon('error-outline', 'AlertCircle');
export const ArrowLeft = lineIcon('arrow-back', 'ArrowLeft');
export const CheckCircle = lineIcon('check-circle-outline', 'CheckCircle');
export const XCircle = lineIcon('highlight-off', 'XCircle');
export const HelpCircle = lineIcon('help-outline', 'HelpCircle');
export const Phone = lineIcon('phone', 'Phone');
export const Mail = lineIcon('mail-outline', 'Mail');
export const Flag = lineIcon('outlined-flag', 'Flag');
export const RotateCcw = lineIcon('replay', 'RotateCcw');
export const MessageCircle = lineIcon('chat-bubble-outline', 'MessageCircle');
