import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import React, { useRef, useState } from 'react';
import {
  Image,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import type { AttachmentMeta } from '../../lib/services/database.types';

/** The job's photos, edge to edge. Swipe on a phone; the web also gets arrows. */
export function PhotoCarousel({
  photos,
  width,
  height,
  uriFor,
  onOpen,
}: {
  photos: AttachmentMeta[];
  width: number;
  height: number;
  uriFor: (photo: AttachmentMeta) => string | undefined;
  onOpen: (photo: AttachmentMeta) => void;
}) {
  const scrollRef = useRef<ScrollView>(null);
  const [scrolledTo, setScrolledTo] = useState(0);
  // A live edit can remove the photo being looked at.
  const index = Math.min(scrolledTo, photos.length - 1);
  if (photos.length === 0 || width <= 0) return null;

  const goTo = (next: number) => {
    scrollRef.current?.scrollTo({ x: next * width, animated: true });
    setScrolledTo(next);
  };
  const handleScrollEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) =>
    setScrolledTo(Math.max(0, Math.round(e.nativeEvent.contentOffset.x / width)));

  return (
    <View style={{ height }} testID="detail-photos">
      <ScrollView
        ref={scrollRef}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={handleScrollEnd}
      >
        {photos.map((photo, i) => (
          <TouchableOpacity
            key={photo.id}
            activeOpacity={0.95}
            onPress={() => onOpen(photo)}
            accessibilityRole="imagebutton"
            accessibilityLabel={`Photo ${i + 1} of ${photos.length}`}
          >
            <Image source={{ uri: uriFor(photo) }} style={{ width, height }} resizeMode="cover" />
          </TouchableOpacity>
        ))}
      </ScrollView>
      {Platform.OS === 'web' && index > 0 && (
        <TouchableOpacity
          style={[styles.arrow, styles.left, { top: height / 2 - 22 }]}
          onPress={() => goTo(index - 1)}
          accessibilityRole="button"
          accessibilityLabel="Previous photo"
        >
          <MaterialIcons name="chevron-left" size={28} color="#fff" />
        </TouchableOpacity>
      )}
      {Platform.OS === 'web' && index < photos.length - 1 && (
        <TouchableOpacity
          style={[styles.arrow, styles.right, { top: height / 2 - 22 }]}
          onPress={() => goTo(index + 1)}
          accessibilityRole="button"
          accessibilityLabel="Next photo"
        >
          <MaterialIcons name="chevron-right" size={28} color="#fff" />
        </TouchableOpacity>
      )}
      {photos.length > 1 && (
        <View
          style={styles.counter}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <Text style={styles.counterText} maxFontSizeMultiplier={1.4}>
            {index + 1} / {photos.length}
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  arrow: {
    position: 'absolute',
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  left: { left: 10 },
  right: { right: 10 },
  counter: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    paddingHorizontal: 9,
    paddingVertical: 2,
    borderRadius: 11,
    backgroundColor: 'rgba(0,0,0,0.7)',
  },
  counterText: { color: '#fff', fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] },
});
