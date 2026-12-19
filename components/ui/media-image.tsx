import { Image, type ImageErrorEventData, type ImageProps } from 'expo-image';
import React from 'react';
import { useMediaLink } from '../../hooks/useMediaLink';

export interface MediaImageProps extends Omit<ImageProps, 'source'> {
  /** The stored link: public, private or a file on this device. */
  uri: string | null | undefined;
}

/**
 * An image that may live in the private bucket. Use it instead of
 * `<Image source={{ uri }}>` for anything another person sent: a chat photo,
 * completion proof, dispute evidence. A stored private link drawn directly
 * stops opening after a week.
 */
export function MediaImage({ uri, onError, ...props }: MediaImageProps) {
  const link = useMediaLink(uri);
  return (
    <Image
      {...props}
      source={link.uri ? (link.cacheKey ? { uri: link.uri, cacheKey: link.cacheKey } : { uri: link.uri }) : null}
      onError={(event: ImageErrorEventData) => {
        // A link can run out while the screen is open; only a second failure
        // means the file really can't be shown.
        if (!link.retry()) onError?.(event);
      }}
    />
  );
}
