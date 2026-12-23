// components/admin/ConfirmSheet.tsx - The admin console's one confirm / choice
// sheet, and its in-page notice banner (FIN-10, UX-04).
//
// Why this exists:
//  - react-native-web's Alert.alert is a no-op. Every money action, suspend,
//    ban and dispute resolution in the console was gated behind one, so on web
//    nothing happened when an operator pressed the button, and any error shown
//    through Alert vanished too.
//  - Android shows at most three alert buttons. The report sheet lost Suspend,
//    Ban and Dismiss, and the six-reason pickers lost options and Cancel.
//
// One provider sits in app/admin/_layout.tsx. Screens call:
//
//   const sheet = useAdminSheet();
//   if (!(await sheet.confirm({ title, body, target, destructive }))) return;
//   const reason = await sheet.choose({ title, options });   // null = cancelled
//   sheet.notify({ tone: 'error', title, message });           // in-page, not modal
//
// The sheet is a React Native Modal, which react-native-web renders as a
// portal, so it behaves the same on iOS, Android and web. iOS cannot present a
// Modal over another open Modal: don't call confirm/choose from inside a
// screen's own Modal.
import { MaterialIcons } from '@expo/vector-icons';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AccessibilityInfo,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
  View,
  type KeyboardEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAppTheme } from '../../hooks/use-app-theme';
import type { AppTheme } from '../../lib/themes/types';

/* ─────────────────────────── Types ─────────────────────────── */

/**
 * One "who and what" line in a confirm. Money and trust confirms list the
 * person, the amount, the job and the state it ends in, so the operator
 * reads what they are about to change instead of a bare "Are you sure?".
 */
export interface SheetTargetRow {
  label: string;
  value: string;
  /** Identifiers: smaller text, truncated in the middle. */
  mono?: boolean;
  /** Colours the value, e.g. the resulting state of a ban. */
  tone?: 'default' | 'danger' | 'warning' | 'success';
}

export interface ConfirmOptions {
  title: string;
  body?: string;
  target?: SheetTargetRow[];
  /** Defaults to "Confirm". */
  confirmLabel?: string;
  /** Defaults to "Cancel". */
  cancelLabel?: string;
  /** Red confirm button. Use for anything that moves money or restricts someone. */
  destructive?: boolean;
  /**
   * When set, Confirm stays disabled until this exact phrase is typed (case
   * and surrounding spaces ignored). For actions that can't be undone here.
   */
  typedPhrase?: string;
}

export interface ChoiceOption<T> {
  value: T;
  label: string;
  description?: string;
  destructive?: boolean;
}

export interface ChooseOptions<T> {
  title: string;
  body?: string;
  target?: SheetTargetRow[];
  options: ChoiceOption<T>[];
  /** Defaults to "Cancel". Always shown, however many options there are. */
  cancelLabel?: string;
}

export type AdminNoticeTone = 'error' | 'warning' | 'success' | 'info';

export interface AdminNoticeInput {
  tone: AdminNoticeTone;
  title: string;
  message?: string;
  /**
   * Keep the notice through the next navigation, for a screen that reports a
   * result and then goes back. Otherwise a notice belongs to the screen it was
   * raised on and is cleared when the route changes.
   */
  keepOnNavigate?: boolean;
}

export interface AdminSheetApi {
  /** Resolves true on Confirm, false on Cancel, backdrop, back button or Escape. */
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  /** Resolves the chosen option's value, or null when cancelled. */
  choose: <T>(options: ChooseOptions<T>) => Promise<T | null>;
  /** Shows an in-page banner. Errors and warnings stay until dismissed; others clear after a few seconds. */
  notify: (notice: AdminNoticeInput) => void;
  clearNotice: () => void;
}

/* ─────────────────────────── Pure helpers (tested) ─────────────────────────── */

/** Whether the typed text satisfies a confirm's typedPhrase. */
export function phraseMatches(typed: string, phrase: string | undefined): boolean {
  if (!phrase) return true;
  return typed.trim().toLowerCase() === phrase.trim().toLowerCase();
}

/**
 * The message of a thrown value, or the fallback. Never "[object Object]".
 * supabase-js errors are plain { message, code } objects, not Errors.
 */
export function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  if (typeof err === 'object' && err !== null) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
}

/** How long a success or info notice stays up. Errors and warnings stay until dismissed. */
export const NOTICE_AUTO_DISMISS_MS = 6000;

/* ─────────────────────────── Context ─────────────────────────── */

type PendingRequest =
  | { kind: 'confirm'; options: ConfirmOptions; resolve: (value: boolean) => void }
  | { kind: 'choose'; options: ChooseOptions<unknown>; resolve: (value: unknown) => void };

interface ActiveNotice extends AdminNoticeInput {
  id: number;
}

const AdminSheetContext = createContext<AdminSheetApi | null>(null);

/**
 * The admin sheet API. Throws outside AdminSheetProvider on purpose: a silent
 * fallback that resolved "cancelled" would bring back the bug this replaces,
 * where pressing a money button did nothing and said nothing.
 */
export function useAdminSheet(): AdminSheetApi {
  const api = useContext(AdminSheetContext);
  if (!api) {
    throw new Error('useAdminSheet must be used inside <AdminSheetProvider> (app/admin/_layout.tsx).');
  }
  return api;
}

function cancelValue(request: PendingRequest) {
  return request.kind === 'confirm' ? false : null;
}

export function AdminSheetProvider({
  children,
  routeKey,
}: {
  children: React.ReactNode;
  /** The current route. A change clears notices raised on the previous screen. */
  routeKey?: string;
}) {
  const [request, setRequest] = useState<PendingRequest | null>(null);
  const [visible, setVisible] = useState(false);
  const activeRef = useRef<PendingRequest | null>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [notice, setNotice] = useState<ActiveNotice | null>(null);
  const noticeSeqRef = useRef(0);

  const open = useCallback((next: PendingRequest) => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    const previous = activeRef.current;
    activeRef.current = next;
    // A second request replaces the first; the first counts as cancelled so
    // its caller never hangs on a promise that will not settle.
    if (previous) previous.resolve(cancelValue(previous) as never);
    setRequest(next);
    setVisible(true);
  }, []);

  const settle = useCallback((value: unknown) => {
    const current = activeRef.current;
    // Settles once: a second tap on Confirm during the fade-out does nothing.
    if (!current) return;
    activeRef.current = null;
    // Hide on a timer rather than now. A caller that chains sheets (choose a
    // reason, then confirm) opens the next one from the awaited promise, which
    // runs before this timer, so the open Modal swaps its content instead of
    // being dismissed and presented again, which iOS can refuse mid-animation.
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null;
      if (!activeRef.current) setVisible(false);
    }, 50);
    current.resolve(value as never);
  }, []);

  const cancel = useCallback(() => {
    const current = activeRef.current;
    if (current) settle(cancelValue(current));
  }, [settle]);

  // Never leave a caller awaiting a sheet that can no longer answer.
  useEffect(
    () => () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      const current = activeRef.current;
      activeRef.current = null;
      if (current) current.resolve(cancelValue(current) as never);
    },
    []
  );

  const notify = useCallback((input: AdminNoticeInput) => {
    noticeSeqRef.current += 1;
    const next = { ...input, id: noticeSeqRef.current };
    setNotice(next);
    const spoken = [input.title, input.message].filter(Boolean).join('. ');
    if (spoken) AccessibilityInfo.announceForAccessibility?.(spoken);
  }, []);

  const clearNotice = useCallback(() => setNotice(null), []);

  // Success and info notices clear themselves; errors and warnings wait for
  // the operator, because a missed failure on a money action is the worse miss.
  useEffect(() => {
    if (!notice || notice.tone === 'error' || notice.tone === 'warning') return;
    const timer = setTimeout(() => {
      setNotice((current) => (current?.id === notice.id ? null : current));
    }, NOTICE_AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  // A notice belongs to the screen that raised it.
  const lastRouteRef = useRef(routeKey);
  useEffect(() => {
    if (lastRouteRef.current === routeKey) return;
    lastRouteRef.current = routeKey;
    setNotice((current) => {
      if (!current) return current;
      return current.keepOnNavigate ? { ...current, keepOnNavigate: false } : null;
    });
  }, [routeKey]);

  const api = useMemo<AdminSheetApi>(
    () => ({
      confirm: (options) =>
        new Promise<boolean>((resolve) => open({ kind: 'confirm', options, resolve })),
      choose: <T,>(options: ChooseOptions<T>) =>
        new Promise<T | null>((resolve) =>
          open({
            kind: 'choose',
            options: options as ChooseOptions<unknown>,
            resolve: resolve as (value: unknown) => void,
          })
        ),
      notify,
      clearNotice,
    }),
    [open, notify, clearNotice]
  );

  return (
    <AdminSheetContext.Provider value={api}>
      <View style={{ flex: 1 }}>
        {children}
        {notice ? <AdminNoticeBanner notice={notice} onDismiss={clearNotice} /> : null}
      </View>
      <Modal
        visible={visible}
        transparent
        animationType="fade"
        onRequestClose={cancel}
        statusBarTranslucent
        navigationBarTranslucent
      >
        {request ? (
          <SheetBody key={requestKey(request)} request={request} onSettle={settle} onCancel={cancel} />
        ) : null}
      </Modal>
    </AdminSheetContext.Provider>
  );
}

// A fresh key per request resets the typed phrase between chained sheets.
const requestKeys = new WeakMap<PendingRequest, number>();
let requestKeySeq = 0;
function requestKey(request: PendingRequest): number {
  let key = requestKeys.get(request);
  if (key == null) {
    requestKeySeq += 1;
    key = requestKeySeq;
    requestKeys.set(request, key);
  }
  return key;
}

/* ─────────────────────────── Sheet ─────────────────────────── */

/**
 * Bottom inset for the on-screen keyboard. A Modal's window is not resized for
 * the keyboard on iOS, nor on Android under Expo's forced edge-to-edge, so the
 * sheet lifts itself by the keyboard's height. Web needs nothing.
 */
function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvent, (e: KeyboardEvent) =>
      setHeight(e.endCoordinates?.height ?? 0)
    );
    const hide = Keyboard.addListener(hideEvent, () => setHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return height;
}

function SheetBody({
  request,
  onSettle,
  onCancel,
}: {
  request: PendingRequest;
  onSettle: (value: unknown) => void;
  onCancel: () => void;
}) {
  const { theme } = useAppTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const keyboardHeight = useKeyboardHeight();
  const [typed, setTyped] = useState('');

  // Phones get a bottom sheet; a wide web window gets a centred dialog.
  const wide = width >= 640;
  const { title, body, target } = request.options;
  const cancelLabel = request.options.cancelLabel ?? 'Cancel';

  const confirmOptions = request.kind === 'confirm' ? request.options : null;
  const phrase = confirmOptions?.typedPhrase;
  const canConfirm = phraseMatches(typed, phrase);

  return (
    <View
      style={[
        styles.backdrop,
        {
          justifyContent: wide ? 'center' : 'flex-end',
          paddingBottom: keyboardHeight,
        },
      ]}
    >
      {/* Tapping outside the sheet cancels, like Escape and Android back. */}
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={onCancel}
        accessibilityRole="button"
        accessibilityLabel={cancelLabel}
        testID="admin-sheet-backdrop"
      />
      <View
        style={[
          styles.sheet,
          wide ? styles.sheetWide : styles.sheetNarrow,
          {
            maxHeight: Math.max(240, (height - keyboardHeight) * 0.88),
            paddingBottom: wide ? theme.spacing.xl : theme.spacing.lg + insets.bottom,
          },
        ]}
        accessibilityViewIsModal
        accessibilityRole={Platform.OS === 'web' ? undefined : 'alert'}
        // react-native-web maps these to role="dialog" / aria-modal.
        {...(Platform.OS === 'web' ? ({ role: 'dialog', 'aria-modal': true, 'aria-label': title } as object) : {})}
        testID={request.kind === 'confirm' ? 'admin-confirm-sheet' : 'admin-choice-sheet'}
      >
        {!wide ? <View style={styles.grabber} /> : null}
        <ScrollView
          style={{ flexGrow: 0 }}
          contentContainerStyle={{ paddingBottom: theme.spacing.sm }}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={styles.title} accessibilityRole="header">
            {title}
          </Text>
          {body ? <Text style={styles.body}>{body}</Text> : null}

          {target && target.length > 0 ? (
            <View style={styles.targetBox} testID="admin-sheet-target">
              {target.map((row, index) => (
                <View
                  key={`${row.label}-${index}`}
                  style={[styles.targetRow, index === target.length - 1 && { borderBottomWidth: 0 }]}
                >
                  <Text style={styles.targetLabel}>{row.label}</Text>
                  <Text
                    style={[
                      styles.targetValue,
                      row.mono && styles.targetValueMono,
                      row.tone === 'danger' && { color: theme.errorText },
                      row.tone === 'warning' && { color: theme.warningText },
                      row.tone === 'success' && { color: theme.successText },
                    ]}
                    numberOfLines={row.mono ? 1 : 3}
                    ellipsizeMode={row.mono ? 'middle' : 'tail'}
                    selectable
                  >
                    {row.value}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {request.kind === 'choose' ? (
            <View style={{ marginTop: theme.spacing.md }}>
              {request.options.options.map((option, index) => (
                <TouchableOpacity
                  key={`${String(option.value)}-${index}`}
                  style={styles.option}
                  onPress={() => onSettle(option.value)}
                  accessibilityRole="button"
                  accessibilityLabel={option.label}
                  testID={`admin-sheet-option-${index}`}
                >
                  <View style={{ flex: 1 }}>
                    <Text
                      style={[styles.optionLabel, option.destructive && { color: theme.errorText }]}
                    >
                      {option.label}
                    </Text>
                    {option.description ? (
                      <Text style={styles.optionDescription}>{option.description}</Text>
                    ) : null}
                  </View>
                  <MaterialIcons name="chevron-right" size={20} color={theme.textSecondary} />
                </TouchableOpacity>
              ))}
            </View>
          ) : null}

          {phrase ? (
            <View style={{ marginTop: theme.spacing.lg }}>
              <Text style={styles.phraseLabel}>
                Type <Text style={styles.phraseWord}>{phrase}</Text> to confirm
              </Text>
              <TextInput
                value={typed}
                onChangeText={setTyped}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                spellCheck={false}
                placeholder={phrase}
                placeholderTextColor={theme.textDisabled}
                style={styles.phraseInput}
                accessibilityLabel={`Type ${phrase} to confirm`}
                testID="admin-sheet-phrase"
                onSubmitEditing={() => {
                  if (canConfirm) onSettle(true);
                }}
              />
            </View>
          ) : null}
        </ScrollView>

        <View style={[styles.actions, wide && styles.actionsWide]}>
          {confirmOptions ? (
            <TouchableOpacity
              style={[
                styles.button,
                wide && styles.buttonWide,
                {
                  backgroundColor: confirmOptions.destructive ? theme.error : theme.primary,
                  opacity: canConfirm ? 1 : 0.45,
                },
              ]}
              onPress={() => onSettle(true)}
              disabled={!canConfirm}
              accessibilityRole="button"
              accessibilityLabel={confirmOptions.confirmLabel ?? 'Confirm'}
              accessibilityState={{ disabled: !canConfirm }}
              testID="admin-sheet-confirm"
            >
              <Text style={[styles.buttonText, { color: theme.onPrimary }]}>
                {confirmOptions.confirmLabel ?? 'Confirm'}
              </Text>
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity
            style={[styles.button, styles.cancelButton, wide && styles.buttonWide]}
            onPress={onCancel}
            accessibilityRole="button"
            accessibilityLabel={cancelLabel}
            testID="admin-sheet-cancel"
          >
            <Text style={[styles.buttonText, { color: theme.text }]}>{cancelLabel}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

/* ─────────────────────────── Notice banner ─────────────────────────── */

const NOTICE_ICON: Record<AdminNoticeTone, keyof typeof MaterialIcons.glyphMap> = {
  error: 'error-outline',
  warning: 'warning-amber',
  success: 'check-circle-outline',
  info: 'info-outline',
};

function AdminNoticeBanner({ notice, onDismiss }: { notice: ActiveNotice; onDismiss: () => void }) {
  const { theme } = useAppTheme();
  const insets = useSafeAreaInsets();
  const palette = {
    error: { fg: theme.errorText, bg: theme.errorTint, edge: theme.error },
    warning: { fg: theme.warningText, bg: theme.warningTint, edge: theme.warning },
    success: { fg: theme.successText, bg: theme.successTint, edge: theme.success },
    info: { fg: theme.infoText, bg: theme.infoTint, edge: theme.info },
  }[notice.tone];

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: insets.bottom + theme.spacing.md,
        alignItems: 'center',
        paddingHorizontal: theme.spacing.lg,
      }}
    >
      <View
        style={{
          width: '100%',
          maxWidth: 560,
          flexDirection: 'row',
          alignItems: 'flex-start',
          gap: theme.spacing.sm,
          padding: theme.spacing.md,
          borderRadius: theme.radius.md,
          backgroundColor: theme.surface,
          borderWidth: 1,
          borderColor: palette.edge,
          borderLeftWidth: 4,
          ...theme.shadows.md,
        }}
        accessibilityRole="alert"
        accessibilityLiveRegion={notice.tone === 'error' ? 'assertive' : 'polite'}
        testID={`admin-notice-${notice.tone}`}
      >
        <View
          style={{
            width: 28,
            height: 28,
            borderRadius: 14,
            backgroundColor: palette.bg,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <MaterialIcons name={NOTICE_ICON[notice.tone]} size={18} color={palette.fg} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 14, fontWeight: '700', color: theme.text }}>{notice.title}</Text>
          {notice.message ? (
            <Text
              style={{ fontSize: 13, color: theme.textSecondary, marginTop: 2, lineHeight: 18 }}
              selectable
            >
              {notice.message}
            </Text>
          ) : null}
        </View>
        <TouchableOpacity
          onPress={onDismiss}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          accessibilityRole="button"
          accessibilityLabel="Dismiss"
          testID="admin-notice-dismiss"
        >
          <MaterialIcons name="close" size={18} color={theme.textSecondary} />
        </TouchableOpacity>
      </View>
    </View>
  );
}

/* ─────────────────────────── Styles ─────────────────────────── */

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      alignItems: 'center',
      backgroundColor: 'rgba(0,0,0,0.5)',
    },
    sheet: {
      width: '100%',
      backgroundColor: theme.surface,
      paddingHorizontal: theme.spacing.xl,
      paddingTop: theme.spacing.lg,
      borderColor: theme.border,
      borderWidth: 1,
    },
    sheetNarrow: {
      borderTopLeftRadius: theme.radius.xl,
      borderTopRightRadius: theme.radius.xl,
      borderBottomWidth: 0,
    },
    sheetWide: {
      maxWidth: 520,
      borderRadius: theme.radius.xl,
      paddingTop: theme.spacing.xl,
    },
    grabber: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      borderRadius: 2,
      backgroundColor: theme.border,
      marginBottom: theme.spacing.md,
    },
    title: {
      fontSize: 18,
      fontWeight: '700',
      color: theme.text,
    },
    body: {
      fontSize: 14,
      lineHeight: 20,
      color: theme.textSecondary,
      marginTop: theme.spacing.sm,
    },
    targetBox: {
      marginTop: theme.spacing.lg,
      borderRadius: theme.radius.md,
      backgroundColor: theme.surfaceSecondary,
      paddingHorizontal: theme.spacing.md,
    },
    targetRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'flex-start',
      gap: theme.spacing.md,
      paddingVertical: theme.spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.border,
    },
    targetLabel: {
      fontSize: 13,
      color: theme.textSecondary,
    },
    targetValue: {
      flex: 1,
      fontSize: 14,
      fontWeight: '600',
      color: theme.text,
      textAlign: 'right',
    },
    targetValueMono: {
      fontSize: 12,
    },
    option: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing.md,
      minHeight: 48,
      paddingVertical: theme.spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.border,
    },
    optionLabel: {
      fontSize: 15,
      fontWeight: '600',
      color: theme.text,
    },
    optionDescription: {
      fontSize: 12,
      color: theme.textSecondary,
      marginTop: 2,
    },
    phraseLabel: {
      fontSize: 13,
      color: theme.textSecondary,
      marginBottom: theme.spacing.sm,
    },
    phraseWord: {
      fontWeight: '700',
      color: theme.text,
    },
    phraseInput: {
      backgroundColor: theme.surfaceSecondary,
      borderRadius: theme.radius.md,
      borderWidth: 1,
      borderColor: theme.border,
      paddingHorizontal: theme.spacing.md,
      paddingVertical: theme.spacing.md,
      fontSize: 15,
      color: theme.text,
    },
    actions: {
      gap: theme.spacing.sm,
      marginTop: theme.spacing.md,
    },
    actionsWide: {
      flexDirection: 'row-reverse',
    },
    button: {
      minHeight: 48,
      borderRadius: theme.radius.md,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: theme.spacing.lg,
    },
    buttonWide: {
      flex: 1,
    },
    cancelButton: {
      backgroundColor: 'transparent',
      borderWidth: 1,
      borderColor: theme.border,
    },
    buttonText: {
      fontSize: 15,
      fontWeight: '700',
    },
  });
