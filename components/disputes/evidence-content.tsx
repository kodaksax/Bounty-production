import { MaterialIcons } from '@expo/vector-icons';
import React, { useMemo, useState } from 'react';
import { Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useAppThemeContext } from '../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../lib/themes/types';
import type { Attachment, DisputeEvidence } from '../../lib/types';
import { showToast } from '../../lib/toast';
import { getMediaKind, mediaFileName } from '../../lib/utils/message-media';
import { isRemoteProofUrl } from '../../lib/utils/work-submission';
import { AttachmentViewerModal } from '../attachment-viewer-modal';
import { MediaImage } from '../ui/media-image';

export type EvidenceView = Pick<DisputeEvidence, 'id' | 'type' | 'content' | 'description' | 'mimeType' | 'fileSize'>;

function fileName(item: EvidenceView): string {
  return item.description?.trim() || mediaFileName(item.content) || 'File';
}

/**
 * One piece of dispute evidence, whatever kind it is: text in full, a link
 * that opens, a photo you can see, a file you can open. Photos and files used
 * to appear only as a name, so nobody, the admin deciding the dispute
 * included, could look at them.
 */
export function EvidenceContent({ item }: { item: EvidenceView }) {
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const [open, setOpen] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);

  if (item.type === 'text') {
    return (
      <Text style={s.text} selectable>
        {item.content}
      </Text>
    );
  }

  if (item.type === 'link') {
    const openLink = () => {
      Linking.openURL(item.content).catch(() => showToast({ message: "Couldn't open that link.", tone: 'error' }));
    };
    return (
      <View>
        {item.description ? <Text style={s.text}>{item.description}</Text> : null}
        {isRemoteProofUrl(item.content) ? (
          <TouchableOpacity accessibilityRole="link" onPress={openLink} style={s.row}>
            <MaterialIcons name="open-in-new" size={18} color={theme.primaryLight} />
            <Text style={s.linkText} numberOfLines={2}>
              {item.content}
            </Text>
          </TouchableOpacity>
        ) : (
          <Text style={s.text} selectable>
            {item.content}
          </Text>
        )}
      </View>
    );
  }

  const name = fileName(item);
  // Older versions could save a path on the sender's phone instead of a link.
  if (!isRemoteProofUrl(item.content)) {
    return (
      <View style={s.row}>
        <MaterialIcons name="broken-image" size={18} color={theme.textSecondary} />
        <Text style={s.missing}>{`${name} never reached us`}</Text>
      </View>
    );
  }

  const isImage = item.type === 'image' || item.mimeType?.startsWith('image/') || getMediaKind(item.content) === 'image';
  const attachment: Attachment = {
    id: item.id,
    name,
    uri: item.content,
    remoteUri: item.content,
    mimeType: item.mimeType ?? (isImage ? 'image/jpeg' : undefined),
    size: item.fileSize,
    status: 'uploaded',
  };
  return (
    <View>
      <TouchableOpacity
        accessibilityRole={isImage ? 'imagebutton' : 'button'}
        accessibilityLabel={`Open ${name}`}
        activeOpacity={0.85}
        onPress={() => setOpen(true)}
        style={isImage && !imageFailed ? undefined : s.row}
        testID={`evidence-open-${item.id}`}
      >
        {isImage && !imageFailed ? (
          <>
            <MediaImage uri={item.content} style={s.image} contentFit="cover" transition={120} onError={() => setImageFailed(true)} />
            <Text style={s.caption} numberOfLines={1}>
              {name}
            </Text>
          </>
        ) : (
          <>
            <MaterialIcons name={isImage ? 'broken-image' : 'insert-drive-file'} size={20} color={theme.primaryLight} />
            <Text style={s.linkText} numberOfLines={1}>
              {name}
            </Text>
          </>
        )}
      </TouchableOpacity>
      {open ? <AttachmentViewerModal visible attachment={attachment} onClose={() => setOpen(false)} /> : null}
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    text: { fontSize: 14, lineHeight: 20, color: theme.text },
    missing: { flex: 1, fontSize: 14, lineHeight: 20, color: theme.textSecondary, fontStyle: 'italic' },
    row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
    linkText: { flex: 1, fontSize: 14, lineHeight: 20, color: theme.primaryLight },
    image: { width: '100%', height: 180, borderRadius: 12, backgroundColor: theme.surfaceSecondary },
    caption: { fontSize: 13, color: theme.textSecondary, marginTop: 6 },
  });
