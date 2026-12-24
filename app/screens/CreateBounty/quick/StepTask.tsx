import { MaterialIcons } from '@expo/vector-icons';
import { BountyRequirementsEditor } from '../../../../components/bounty-requirements-editor';
import type { BountyDraft } from 'app/hooks/useBountyDraft';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  type LayoutChangeEvent,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { TabStatusBarStyle } from '../../../../components/ui/tab-pager';
import { useComposerTemplateDetails } from '../../../../lib/experiments/composer-template-details';
import { usePaymentPromiseCopy } from '../../../../lib/experiments/payment-promise-copy';
import { analyticsService } from '../../../../lib/services/analytics-service';
import { paymentPromiseStrings } from '../../../../lib/strings/payment-promise';
import { validateContactInfo, validateTitle } from '../../../../lib/utils/bounty-validation';
import { useAppThemeContext } from '../../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../../lib/themes/types';
import { DIALOG_LEAVE_MS } from '../../../../components/poster/confirm-dialog';
import { PosterDialog } from '../../../../components/poster/overlays';
import { PosterButton } from '../../../../components/poster/poster-button';
import { InfoTooltip } from '../../../../components/ui/tooltip';
import { trackTrustContentViewed } from '../../../../lib/analytics/trust-content';
import { composerScreenForStep, type ComposerTelemetry, type MissingField } from '../composerTelemetry';
import { BlockedTapCapture } from './BlockedTapCapture';
import { StepProgressRow, useStepEntrance } from './QuickStepLayout';
import { SuggestionPlaceholder } from './SuggestionPlaceholder';
import { withAlpha } from '../../../../lib/utils';
import { findTaskTemplateByTitle, TASK_TEMPLATES, type TaskTemplate } from './taskTemplates';
import { isOwnTemplateExample, isTemplateExample, validateTaskDetail, wordsMissing } from './taskDetails';
import { planTemplateTap, replacesOwnTitle } from './templateTap';
import {
  applyWhenChip,
  describeWhenChip,
  detailFollowingTitle,
  removeWhenChip,
  selectedWhenChip,
  WHEN_CHIPS,
  type WhenChip,
} from './whenChips';
import {
  MAX_TITLE_LENGTH as MAX_LENGTH,
  stepTaskBlockedNotice,
  stepTaskHint,
} from './stepTaskCopy';

// Cycled in the empty field to show the kind of answer that works here. These
// are examples only — none of them is ever written into the draft.
const SUGGESTIONS = [
  'Walk my dog around the block',
  'Pick up groceries',
  'Assemble my desk',
  'Mount my TV',
  'Wait in line for me',
  'Take photos of my car',
];

// Placeholder for a title the poster typed themselves.
const CUSTOM_DETAIL_EXAMPLE = 'Two boxes from my car up to the 3rd floor, Sunday after 2pm';

const CHECK_DETAILS_HINT = 'Check your details still fit this job';

type Field = 'title' | 'description';

// Room kept between a focused field and the edges of what's visible.
const FIELD_MARGIN = 12;

// A blur followed by a focus (moving title → details) shouldn't unpin and
// re-pin the footer for a frame in between.
const BLUR_SETTLE_MS = 120;

// How long after the composer opens from Search the details are focused.
const OPEN_FOCUS_DELAY_MS = 300;

// A details focus this soon after the focus asked for on open is that focus,
// not a tap: it isn't reported as the poster's first interaction.
const OPEN_FOCUS_WINDOW_MS = 1000;

interface Box {
  y: number;
  height: number;
}

interface StepTaskProps {
  draft: BountyDraft;
  onUpdate: (data: Partial<BountyDraft>) => void;
  onNext: () => void;
  /** Advances to step 2 after a template tap filled in everything step 1
   * needs. Called once the tap's draft update has rendered, so the host reads
   * the filled-in draft. Omit to keep a template tap on step 1. */
  onTemplateAdvance?: (template: TaskTemplate) => void;
  /** Fired on every focus of an input (or a template tap) with the field it
   * was. The first one is the composer's first real interaction. Optional so
   * tests/older call sites don't need to pass it. */
  onFieldFocus?: (field: 'title' | 'description' | 'template') => void;
  /** Leaves the composer. Omit to hide the close control. */
  onClose?: () => void;
  /** The hero meets the top edge of the screen, so the status bar sits on its
   * green: light icons, and a screen-colour backdrop once it scrolls away.
   * Off when something (the email banner) sits above the hero. */
  tintStatusBar?: boolean;
  /** The status-bar inset, when the hero meets the top edge (the host's top
   * gap for the later steps). The hero pads its progress row by it so the row
   * lands where theirs does. */
  topInset?: number;
  /** Drop-off events. Omitted while the flow is preloaded off-screen. */
  telemetry?: ComposerTelemetry;
  /** Focus the details field once, as the step opens: the title is already
   * filled (Search's "Post this"), so the details are what's left. */
  focusDetailOnOpen?: boolean;
  /** Called once that focus has been asked for. */
  onFocusDetailOnOpenDone?: () => void;
  step: number;
  totalSteps: number;
}

/**
 * Step 1 — a green hero with the question, a raised card holding the title
 * field, an optional but asked-for "What exactly, and when?" field (saved as
 * the bounty's description) and the Next button, and a list of concrete task templates
 * below. Tapping a template prefills title, category, a suggested price and
 * (with the composer-template-details flag on, the default) the template's
 * example as editable details, then goes straight to step 2: the template is
 * a starting point, not a form to fill in again. Step 2 shows what was filled
 * in, with an Edit that comes back here with the details selected.
 *
 * Next needs 3 words the poster wrote across the title and the details
 * together (quick/taskDetails.ts; plan 2026-12-17). Until then the details
 * box alone needed 20 letters, then 10. Under its own template title the
 * untouched example passes; an example left under a typed or different
 * template title does not (it describes another job).
 *
 * Until 2026-12-07 the tap stayed here and waited for the poster to change
 * the example (SBA-03, 2.1.4 on 10-26; #1065). Template posters reaching
 * step 2 fell from 32 of 35 before 10-26 to 6 of 29 after.
 *
 * Under the details, "When do you need it?" chips (Today, Tomorrow, ...)
 * write the chosen time into the details as an editable sentence ("Take
 * trash to dump, tomorrow."), so a short request in the poster's own words
 * can say when in a tap (quick/whenChips.ts). A chip's words don't count
 * toward the 3. A line under the chips says the date that was set, with
 * Remove.
 *
 * A template tapped over a title the poster wrote asks first
 * (quick/templateTap.ts).
 *
 * Unlike the later steps this doesn't use QuickStepLayout: at rest the CTA
 * lives in the card next to the fields. While a field is focused it moves to
 * a bar pinned to the bottom of the step, which the flow root keeps just
 * above the keyboard, and the focused field is kept scrolled into view. In
 * the card it sat below the fold as soon as the keyboard opened, and posters
 * on small Android screens typed for minutes without ever seeing it.
 *
 * A tap on the disabled Next moves focus to the first field still missing
 * and says, in words, what it needs.
 */
export function StepTask({ draft, onUpdate, onNext, onTemplateAdvance, onFieldFocus, onClose, tintStatusBar = true, topInset = 0, telemetry, focusDetailOnOpen = false, onFocusDetailOnOpenDone, step, totalSteps }: StepTaskProps) {
  const { theme } = useAppThemeContext();
  const showPaymentPromise = usePaymentPromiseCopy();
  const templateDetailsOn = useComposerTemplateDetails();
  // Scales off the viewport width so the headline stays proportionate from
  // small phones up to tablets. 375 is the reference width.
  const { width } = useWindowDimensions();
  const scale = Math.min(Math.max(width / 375, 0.85), 1.3);
  const styles = useMemo(() => makeStyles(theme, scale), [theme, scale]);
  const entrance = useStepEntrance();
  const [touched, setTouched] = useState(false);
  const [detailTouched, setDetailTouched] = useState(false);
  const titleInputRef = useRef<TextInput>(null);
  const detailInputRef = useRef<TextInput>(null);
  // Which field has focus. Drives the pinned footer.
  const [focusedField, setFocusedField] = useState<Field | null>(null);
  const focusedFieldRef = useRef<Field | null>(null);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // When the focus asked for on open (focusDetailOnOpen) was requested.
  const openFocusAtRef = useRef(0);
  // The template whose title now sits over details the poster wrote for
  // another job: Next says to check them until they edit them.
  const [checkDetailsFor, setCheckDetailsFor] = useState<string | null>(null);
  // A template waiting for "Use this one instead?", over the poster's own title.
  const [templateToConfirm, setTemplateToConfirm] = useState<TaskTemplate | null>(null);
  const [confirmingTemplate, setConfirmingTemplate] = useState(false);
  // Set by a tap on the disabled Next; cleared once Next is enabled.
  const [blockedTapped, setBlockedTapped] = useState(false);

  // The green hero runs under the status bar (the screen is edge-to-edge and
  // owns its top edge — lib/system-bars.ts). While it covers the bar the icons
  // are light; once it has scrolled out from under it, a backdrop in the
  // screen colour fades in so the card never passes beneath the clock.
  const scrollY = useRef(new Animated.Value(0)).current;
  const [heroHeight, setHeroHeight] = useState(0);
  const heroCoverLimit = Math.max(0, heroHeight - topInset);
  const [heroCoversStatusBar, setHeroCoversStatusBar] = useState(true);

  const error = validateTitle(draft.title);
  const length = (draft.title || '').length;
  const isEmpty = length === 0;
  const detail = draft.description || '';
  const detailLength = detail.trim().length;
  const detailError = validateTaskDetail(draft);
  // Still exactly a template's example: shown with its "Example" label and
  // selected on focus. Under its own template's title that passes Next
  // (ownExample); anywhere else it blocks Next (blockingExample).
  const uneditedExample = isTemplateExample(detail);
  const ownExample = isOwnTemplateExample(draft);
  const blockingExample = uneditedExample && !ownExample;
  const missingWords = wordsMissing(draft);
  // Checked here rather than only at publish, where it surfaces as a generic
  // failure after the poster has already picked a location and price.
  const contactError = validateContactInfo(draft.title, detail);
  const canContinue = !error && !detailError && !contactError;
  // Follows the title: a template's own example, else a generic one. Derived
  // from the title rather than remembered, so it survives drafts and Back.
  const detailExample = findTaskTemplateByTitle(draft.title)?.detailExample ?? CUSTOM_DETAIL_EXAMPLE;
  // The first thing still stopping Next, in the order the fields appear.
  const missingField: MissingField | null = error
    ? 'title'
    : detailError
      ? 'description'
      : contactError
        ? 'contact'
        : null;

  const handleChange = (value: string) => {
    telemetry?.titleFirstTyped(step, draft);
    // A time chip tapped before the title wrote only "Today." into the
    // details; while they still read as the chip wrote them, they follow the
    // title (quick/whenChips.ts detailFollowingTitle).
    const followed = detailFollowingTitle({
      chipId: draft.whenChipId,
      detail: draft.description || '',
      previousTitle: draft.title || '',
      nextTitle: value,
    });
    onUpdate(followed === null ? { title: value } : { title: value, description: followed });
  };

  const handleDetailChange = (value: string) => {
    telemetry?.detailFirstTyped(step, draft);
    setCheckDetailsFor(null);
    onUpdate({ description: value });
  };

  const handleNextPress = () => {
    telemetry?.nextTapped({ step, draft, blocked: false, missingField: null });
    onNext();
  };

  // ---- keeping the focused field in view ----
  // Positions are in the scroll content's coordinates: the card is a direct
  // child of the content, the fields' boxes are relative to the card.
  const scrollRef = useRef<ScrollView>(null);
  const geometryRef = useRef<{
    cardY: number;
    title: Box | null;
    description: Box | null;
    // The details input inside the description block, relative to it.
    detailInput: Box | null;
    viewport: number;
    scrollY: number;
  }>({ cardY: 0, title: null, description: null, detailInput: null, viewport: 0, scrollY: 0 });

  // Scrolls only as far as needed. A field taller than the space left above
  // the keyboard keeps its end (where the caret is) in view.
  const ensureFieldVisible = useCallback((field: Field) => {
    const g = geometryRef.current;
    const box = g[field];
    if (!box || g.viewport <= 0) return;
    const top = g.cardY + box.y - FIELD_MARGIN;
    let bottom = g.cardY + box.y + box.height + FIELD_MARGIN;
    // The details block also holds the "when" chips. When it can't all fit
    // (large text, small screen), keep the input itself in view, not the
    // chips below it.
    if (field === 'description' && bottom - top > g.viewport && g.detailInput) {
      bottom = g.cardY + box.y + g.detailInput.y + g.detailInput.height + FIELD_MARGIN;
    }
    let target: number | null = null;
    if (bottom - top > g.viewport) target = bottom - g.viewport;
    else if (top < g.scrollY) target = top;
    else if (bottom > g.scrollY + g.viewport) target = bottom - g.viewport;
    if (target === null) return;
    const y = Math.max(0, Math.round(target));
    if (Math.abs(y - g.scrollY) < 1) return;
    scrollRef.current?.scrollTo({ y, animated: true });
  }, []);

  const ensureFocusedVisible = useCallback(() => {
    const field = focusedFieldRef.current;
    if (field) ensureFieldVisible(field);
  }, [ensureFieldVisible]);

  // The viewport shrinks as the keyboard opens and the footer pins, so check
  // again whenever it changes, and whenever a focused field grows a line.
  const handleScrollLayout = (e: LayoutChangeEvent) => {
    geometryRef.current.viewport = e.nativeEvent.layout.height;
    ensureFocusedVisible();
  };
  const handleCardLayout = (e: LayoutChangeEvent) => {
    geometryRef.current.cardY = e.nativeEvent.layout.y;
  };
  const handleDetailInputLayout = (e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    geometryRef.current.detailInput = { y, height };
    if (focusedFieldRef.current === 'description') ensureFieldVisible('description');
  };
  const fieldLayout = (field: Field) => (e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    geometryRef.current[field] = { y, height };
    if (focusedFieldRef.current === field) ensureFieldVisible(field);
  };

  const handleFieldFocus = (field: Field) => {
    if (blurTimerRef.current) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
    focusedFieldRef.current = field;
    setFocusedField(field);
    const openFocus = field === 'description' && Date.now() - openFocusAtRef.current < OPEN_FOCUS_WINDOW_MS;
    openFocusAtRef.current = 0;
    // post_field_focused / post_started mean the poster did something; a
    // focus the app made on open is not that.
    if (!openFocus) onFieldFocus?.(field);
    setTimeout(() => ensureFieldVisible(field), 0);
  };

  const handleFieldBlur = (field: Field) => {
    if (field === 'title') setTouched(true);
    else setDetailTouched(true);
    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    blurTimerRef.current = setTimeout(() => {
      blurTimerRef.current = null;
      if (focusedFieldRef.current !== field) return;
      focusedFieldRef.current = null;
      setFocusedField(null);
    }, BLUR_SETTLE_MS);
  };

  useEffect(
    () => () => {
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    },
    []
  );

  const focusField = (field: Field) => {
    (field === 'title' ? titleInputRef : detailInputRef).current?.focus();
    setTimeout(() => ensureFieldVisible(field), 0);
  };
  const focusDetail = () => focusField('description');

  // ---- the disabled Next ----
  // Contact details can be in either field; go to the one that has them.
  const contactField: Field = validateContactInfo(draft.title) ? 'title' : 'description';
  const blockedTarget: Field | null =
    missingField === 'title'
      ? 'title'
      : missingField === 'description'
        ? 'description'
        : missingField === 'contact'
          ? contactField
          : null;
  const copyInput = { title: draft.title || '', detail, missingField, uneditedExample: blockingExample, wordsMissing: missingWords };
  const blockedNotice = blockedTapped && !canContinue ? stepTaskBlockedNotice(copyInput) : null;

  useEffect(() => {
    if (canContinue) setBlockedTapped(false);
  }, [canContinue]);

  const handleNextBlocked = () => {
    telemetry?.nextTapped({ step, draft, blocked: true, missingField });
    setBlockedTapped(true);
    if (blockedTarget) focusField(blockedTarget);
    const notice = stepTaskBlockedNotice(copyInput);
    if (notice) AccessibilityInfo.announceForAccessibility?.(notice);
  };

  const titleErrorShown = touched && !!error && !isEmpty;
  const contactErrorShown = !!contactError;
  // The red line under the details, which waits for the field to lose focus.
  const detailErrorShown = !contactError && detailTouched && !!detailError && detailLength > 0;
  // A message about the details the poster can actually see: the red line, or
  // the bold notice after a tap on the disabled Next. Not the grey hint beside
  // Next ("Add what and when to continue"), which is there from the first
  // render: counting it made post_validation_shown fire ~40 ms after every
  // template tap, before the poster had done anything.
  const detailMessageShown =
    detailErrorShown || (!!blockedNotice && missingField === 'description');
  const detailRule = blockingExample ? 'template_example' : 'min_words';

  useEffect(() => {
    if (!telemetry) return;
    const title = draft.title;
    if (titleErrorShown) telemetry.validationShown({ step, title, field: 'title', rule: 'title' });
    if (contactErrorShown) telemetry.validationShown({ step, title, field: 'contact', rule: 'contact_info' });
    if (detailMessageShown) telemetry.validationShown({ step, title, field: 'description', rule: detailRule });
  }, [telemetry, step, draft.title, titleErrorShown, contactErrorShown, detailMessageShown, detailRule]);

  const cardHint = blockedNotice ?? (checkDetailsFor === draft.title ? CHECK_DETAILS_HINT : stepTaskHint(copyInput));
  // While a field is focused the footer is pinned to the bottom of the step,
  // which the flow root holds just above the keyboard.
  const footerPinned = focusedField !== null;

  const composerScreen = composerScreenForStep(step);

  // Records which marketplace term a poster looked up. Rides alongside the
  // shared post_step_viewed funnel rather than adding a step to it.
  const handleHelpOpen = (term: string) => {
    analyticsService.trackEvent('post_help_opened', {
      surface: 'create_flow',
      step_index: step,
      term,
      composer_screen: composerScreen,
    });
    trackTrustContentViewed('how_it_works', composerScreen, { composer_screen: composerScreen, term });
  };

  // ---- text written into the details for the poster ----
  // Set by a template tap that wrote its example into the details (select it
  // all, so the first keystroke replaces it) or by a "when" chip (caret at
  // the end, to keep typing). Applied once that text reaches the field: the
  // draft update lands a render later.
  const pendingSelectionRef = useRef<{ text: string; start: number; end: number } | null>(null);
  useEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending || detail !== pending.text) return;
    pendingSelectionRef.current = null;
    const timer = setTimeout(() => {
      // Native TextInput has setSelection; on web the ref is the <textarea>.
      const node = detailInputRef.current as unknown as {
        setSelection?: (start: number, end: number) => void;
        setSelectionRange?: (start: number, end: number) => void;
      } | null;
      if (node?.setSelection) node.setSelection(pending.start, pending.end);
      else node?.setSelectionRange?.(pending.start, pending.end);
    }, 0);
    return () => clearTimeout(timer);
  }, [detail]);

  // Set by a template tap that fills in everything step 1 needs; the effect
  // below advances once that draft update has rendered. From then on this
  // step instance ignores template taps (the host unmounts it for step 2;
  // coming Back mounts a fresh one), so a double tap can't apply twice or
  // advance twice.
  const pendingAdvanceRef = useRef<TaskTemplate | null>(null);
  const advancedRef = useRef(false);
  const [templateTapSeq, setTemplateTapSeq] = useState(0);
  useEffect(() => {
    const template = pendingAdvanceRef.current;
    if (!template || (draft.title || '').trim() !== template.title) return;
    pendingAdvanceRef.current = null;
    advancedRef.current = true;
    onTemplateAdvance?.(template);
    // Waits for the tap's draft update; onTemplateAdvance is read when it lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templateTapSeq, draft.title, draft.description]);

  const handleTemplate = (template: TaskTemplate) => {
    if (pendingAdvanceRef.current || advancedRef.current) return;
    onFieldFocus?.('template');
    // The poster has already named their job: ask before replacing it
    // (quick/templateTap.ts has the bounty this comes from).
    if (replacesOwnTitle(draft)) {
      setTemplateToConfirm(template);
      setConfirmingTemplate(true);
      trackTemplateReplace('shown', template);
      return;
    }
    applyTemplate(template);
  };

  const trackTemplateReplace = (action: 'shown' | 'kept' | 'replaced', template: TaskTemplate) => {
    analyticsService.trackEvent('post_template_replace_prompt', {
      surface: 'create_flow',
      action,
      template_id: template.id,
      composer_screen: composerScreen,
    });
  };

  /** Either answer closes the question; a second tap while it fades does nothing. */
  const answerTemplateReplace = (replace: boolean) => {
    if (!confirmingTemplate || !templateToConfirm) return;
    setConfirmingTemplate(false);
    trackTemplateReplace(replace ? 'replaced' : 'kept', templateToConfirm);
    if (replace) applyTemplate(templateToConfirm, { afterDialog: true });
  };

  const applyTemplate = (template: TaskTemplate, { afterDialog = false } = {}) => {
    const plan = planTemplateTap(draft, template, { templateDetailsOn });
    const advance = !!onTemplateAdvance && plan.advance;
    setCheckDetailsFor(plan.checkDetails ? template.title : null);
    if (advance) {
      pendingAdvanceRef.current = template;
      setTemplateTapSeq((n) => n + 1);
    } else if (plan.writesExample) {
      pendingSelectionRef.current = { text: template.detailExample, start: 0, end: template.detailExample.length };
    }
    onUpdate(plan.patch);
    analyticsService.trackEvent('category_selected', {
      surface: 'create_flow',
      category: template.category,
      method: 'template',
      template_id: template.id,
      composer_screen: composerScreen,
    });
    analyticsService.trackEvent('post_chip_tapped', {
      surface: 'create_flow',
      chip_id: template.id,
      category: template.category,
      amount: template.amount,
      composer_screen: composerScreen,
    });
    if (advance) return;
    // Something on step 1 still needs the poster (contact details in their
    // own text, or details written for another job): stay, and take them to
    // the details. The template rows sit below the card, so this also scrolls
    // back up to the field, and focusing it pins Next above the keyboard.
    if (afterDialog) setTimeout(focusDetail, DIALOG_LEAVE_MS);
    else focusDetail();
  };

  // ---- "When do you need it?" ----
  const selectedWhen = selectedWhenChip(detail, draft.whenChipId);
  const whenSet = describeWhenChip(selectedWhen);

  /** Puts a chip's edit in the details, caret at the end. */
  const writeWhenDetail = (next: string, chipId: WhenChip['id'] | null) => {
    if (next !== detail) pendingSelectionRef.current = { text: next, start: next.length, end: next.length };
    onUpdate({ description: next, whenChipId: chipId });
  };

  const handleWhenChip = (chip: WhenChip) => {
    const alreadySet = selectedWhen === chip.id;
    let next = detail;
    if (!chip.phrase) {
      // They will type a time, so an earlier chip's time can't stay behind it.
      next = removeWhenChip({ chipId: draft.whenChipId, title: draft.title || '', detail });
      if (next !== detail) writeWhenDetail(next, null);
    } else if (!alreadySet) {
      next =
        applyWhenChip(chip, {
          title: draft.title || '',
          detail,
          previousChipId: draft.whenChipId,
          detailIsExample: uneditedExample,
        }) ?? detail;
      writeWhenDetail(next, chip.id);
    }
    // Lengths only: the details can hold an address or a phone number.
    analyticsService.trackEvent('post_when_chip_tapped', {
      surface: 'create_flow',
      chip: chip.id,
      // 'already_set' is a second tap on the chosen chip, which changes
      // nothing: the poster isn't sure the first one took.
      result: !chip.phrase ? 'typing' : alreadySet ? 'already_set' : selectedWhen ? 'changed' : 'set',
      details_length_after: next.trim().length,
      composer_screen: composerScreen,
    });
    const said = chip.phrase ? describeWhenChip(chip.id) : null;
    if (said) AccessibilityInfo.announceForAccessibility?.(`Set for ${said}`);
    focusDetail();
  };

  const handleWhenRemove = () => {
    if (!selectedWhen) return;
    const next = removeWhenChip({ chipId: selectedWhen, title: draft.title || '', detail });
    writeWhenDetail(next, null);
    analyticsService.trackEvent('post_when_removed', {
      surface: 'create_flow',
      chip: selectedWhen,
      details_length_after: next.trim().length,
      composer_screen: composerScreen,
    });
    AccessibilityInfo.announceForAccessibility?.('Time removed');
  };

  // Once per open, a beat after the tab switch so the keyboard doesn't open
  // while the shell is still laying out the Post tab.
  useEffect(() => {
    if (!focusDetailOnOpen) return;
    const timer = setTimeout(() => {
      openFocusAtRef.current = Date.now();
      focusDetail();
      onFocusDetailOnOpenDone?.();
    }, OPEN_FOCUS_DELAY_MS);
    return () => clearTimeout(timer);
    // focusDetail reads only refs; the open is what this waits for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusDetailOnOpen]);

  const footer = (
    <>
      <Text
        style={[styles.cardHint, blockedNotice ? styles.cardHintBlocked : null]}
        accessibilityLiveRegion="polite"
        testID="step-task-hint"
      >
        {cardHint}
      </Text>
      <BlockedTapCapture blocked={!canContinue} onBlockedTap={handleNextBlocked}>
        <TouchableOpacity
          onPress={handleNextPress}
          disabled={!canContinue}
          activeOpacity={0.85}
          style={[styles.nextButton, canContinue ? styles.nextButtonEnabled : null]}
          accessibilityRole="button"
          accessibilityLabel="Next"
          accessibilityState={{ disabled: !canContinue }}
        >
          <Text style={[styles.nextLabel, canContinue ? styles.nextLabelEnabled : null]}>
            Next
          </Text>
          <MaterialIcons
            name="arrow-forward"
            size={18}
            color={canContinue ? '#ffffff' : theme.textSecondary}
          />
        </TouchableOpacity>
      </BlockedTapCapture>
    </>
  );

  return (
    <Animated.View style={[styles.root, entrance]}>
      <Animated.ScrollView
        ref={scrollRef}
        testID="step-task-scroll"
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        // Not on web: react-native-web's 'on-drag' blurs the focused input on
        // any scroll, including the scrollTo that brings that input into view.
        keyboardDismissMode={Platform.select({ ios: 'interactive', android: 'on-drag', default: 'none' })}
        showsVerticalScrollIndicator={false}
        onLayout={handleScrollLayout}
        onScroll={Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], {
          useNativeDriver: true,
          listener: (e: { nativeEvent: { contentOffset: { y: number } } }) => {
            const y = e.nativeEvent.contentOffset.y;
            geometryRef.current.scrollY = y;
            const covers = heroHeight === 0 || y <= heroCoverLimit;
            setHeroCoversStatusBar(prev => (prev === covers ? prev : covers));
          },
        })}
        scrollEventThrottle={16}
      >
        {/* Green hero */}
        <View style={[styles.hero, { paddingTop: topInset }]} onLayout={(e) => setHeroHeight(e.nativeEvent.layout.height)}>
          {/* Same row, size and position as steps 2 and 3, recoloured for the green. */}
          <StepProgressRow step={step} totalSteps={totalSteps} onClose={onClose} onPrimary />

          <View style={styles.heroBody}>
            <Text style={styles.title} accessibilityRole="header">
              What do you need done?
            </Text>
            <Text style={styles.subtitle}>
              Name it. Set a reward. Someone nearby gets it done.
            </Text>
            {showPaymentPromise ? (
              <Text style={styles.paymentPromise}>{paymentPromiseStrings.stepTaskLine}</Text>
            ) : null}
          </View>
        </View>

        {/* Raised card overlapping the hero's bottom edge */}
        <View style={styles.card} onLayout={handleCardLayout} testID="step-task-card">
          <View onLayout={fieldLayout('title')} testID="step-task-title-block">
            <TextInput
              ref={titleInputRef}
              value={draft.title}
              onChangeText={handleChange}
              onFocus={() => handleFieldFocus('title')}
              onBlur={() => handleFieldBlur('title')}
              onSubmitEditing={focusDetail}
              multiline
              submitBehavior="blurAndSubmit"
              textAlignVertical="top"
              maxLength={MAX_LENGTH}
              style={styles.input}
              accessibilityLabel="What do you need done?"
              accessibilityHint="For example, walk my dog or wait in line for me"
            />
            {/* Animated examples, shown only while the field is empty. */}
            {isEmpty ? (
              <SuggestionPlaceholder
                suggestions={SUGGESTIONS.map((s) => `e.g. ${s}`)}
                style={styles.suggestion}
              />
            ) : null}
          </View>

          {touched && error && !isEmpty ? <Text style={styles.error}>{error}</Text> : null}

          {/* Optional detail, asked for: becomes the bounty description. */}
          <View style={styles.detailBlock} onLayout={fieldLayout('description')} testID="step-task-detail-block">
            <Text style={styles.detailLabel}>
              What exactly, and when?
            </Text>
            {uneditedExample ? (
              <Text style={styles.exampleLabel} testID="step-task-example-label">
                {ownExample ? 'Example from the template — edit anything that’s different' : 'Example — change it to your task'}
              </Text>
            ) : null}
            <TextInput
              ref={detailInputRef}
              value={detail}
              onChangeText={handleDetailChange}
              onFocus={() => handleFieldFocus('description')}
              onBlur={() => handleFieldBlur('description')}
              onLayout={handleDetailInputLayout}
              onSubmitEditing={canContinue ? onNext : undefined}
              placeholder={detailExample}
              placeholderTextColor={theme.textDisabled}
              // Coming back to an untouched example selects it again.
              selectTextOnFocus={uneditedExample}
              multiline
              submitBehavior="blurAndSubmit"
              textAlignVertical="top"
              style={styles.detailInput}
              accessibilityLabel="What exactly, and when?"
              accessibilityHint={
                ownExample
                  ? 'Filled in from the template. Edit it to match your task and when.'
                  : blockingExample
                  ? 'This is an example: change it to your task and when.'
                  : `Say what you need and when. For example: ${detailExample}`
              }
            />
            {contactError ? (
              <Text style={styles.error}>{contactError}</Text>
            ) : detailErrorShown ? (
              <Text style={styles.error}>{detailError}</Text>
            ) : null}
            {/* Inside the details block, so keeping the focused details in
                view keeps these above the keyboard too. */}
            <Text style={styles.whenLabel}>
              When do you need it?
            </Text>
            <View style={styles.whenChips} testID="step-task-when-chips">
              {WHEN_CHIPS.map((chip) => {
                const selected = selectedWhen === chip.id;
                return (
                  <TouchableOpacity
                    key={chip.id}
                    onPress={() => handleWhenChip(chip)}
                    activeOpacity={0.7}
                    style={[styles.whenChip, selected ? styles.whenChipSelected : null]}
                    accessibilityRole="button"
                    accessibilityLabel={chip.label}
                    accessibilityHint={
                      chip.phrase ? 'Adds this to what you need. You can still change it.' : 'Type the time yourself'
                    }
                    accessibilityState={{ selected }}
                    testID={`step-task-when-${chip.id}`}
                  >
                    <Text style={[styles.whenChipLabel, selected ? styles.whenChipLabelSelected : null]}>
                      {chip.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            {/* What the chosen chip means, as the bounty will carry it, and
                the way to take it back. Without it a tap only lengthened the
                sentence above, and posters tapped the same chip again. */}
            {whenSet ? (
              <View style={styles.whenSet} testID="step-task-when-set">
                <MaterialIcons name="event-available" size={18} color={theme.primaryLight} />
                <Text style={styles.whenSetText}>Set for {whenSet}</Text>
                <TouchableOpacity
                  onPress={handleWhenRemove}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="button"
                  accessibilityLabel="Remove the time"
                  testID="step-task-when-remove"
                >
                  <Text style={styles.whenSetRemove}>Remove</Text>
                </TouchableOpacity>
              </View>
            ) : null}
          </View>

          {footerPinned ? null : <View style={styles.cardFooter}>{footer}</View>}
        </View>

        {/* Templates */}
        <BountyRequirementsEditor category={draft.category} value={draft.requirements}
          onChange={(category, requirements) => onUpdate({ category, requirements })} />
        <View style={styles.listHeader}>
          <Text style={styles.listTitle}>Or start from a popular one</Text>
          <InfoTooltip
            title="How a bounty works"
            content="A bounty is a task you post. A nearby Hunter accepts it and does the work. Each price below is a suggested start you can change on the reward step."
            label="How it works"
            labelStyle={styles.listLink}
            onOpen={() => handleHelpOpen('bounty')}
          />
        </View>

        <View style={styles.list}>
          {TASK_TEMPLATES.map((template, index) => (
            <TouchableOpacity
              key={template.id}
              onPress={() => handleTemplate(template)}
              activeOpacity={0.7}
              style={[styles.row, index > 0 ? styles.rowDivider : null]}
              accessibilityRole="button"
              accessibilityLabel={`${template.title}, suggested $${template.amount}`}
              accessibilityHint="Fills in the task, category, and price"
            >
              <View style={styles.rowIcon}>
                <MaterialIcons name={template.icon} size={18} color={theme.primaryLight} />
              </View>
              <Text style={styles.rowTitle} numberOfLines={1}>
                {template.title}
              </Text>
              <Text style={styles.rowAmount}>${template.amount}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </Animated.ScrollView>

      {/* Outside the scroll body, so it stays put above the keyboard. */}
      {footerPinned ? (
        <View style={styles.pinnedFooter} testID="step-task-pinned-footer">
          {footer}
        </View>
      ) : null}

      {templateToConfirm ? (
        <PosterDialog
          visible={confirmingTemplate}
          title="Replace what you wrote?"
          body={`Your job is “${(draft.title || '').trim()}”. This changes it to “${templateToConfirm.title}” with a suggested price of $${templateToConfirm.amount}.`}
          onClose={() => answerTemplateReplace(false)}
          testID="template-replace"
        >
          <PosterButton label="Keep mine" onPress={() => answerTemplateReplace(false)} testID="template-replace-keep" />
          <PosterButton
            kind="neutral"
            label="Replace it"
            onPress={() => answerTemplateReplace(true)}
            testID="template-replace-confirm"
          />
        </PosterDialog>
      ) : null}

      {tintStatusBar ? (
        <>
          <TabStatusBarStyle tab="postings" style={heroCoversStatusBar ? 'light' : null} />
          {/* Driven by the same JS scroll state as the icons: an interpolation
              of the native-driven scroll value, swapped once the hero is
              measured, never reached the native view on Android. */}
          <View
            pointerEvents="none"
            testID="step-task-status-bar-backdrop"
            style={[
              styles.statusBarBackdrop,
              { height: topInset, opacity: heroCoversStatusBar ? 0 : 1 },
            ]}
          />
        </>
      ) : null}
    </Animated.View>
  );
}

export default StepTask;

// White reads on #008E2A in both themes; the brand's dark ink doesn't (≈2.8:1).
const HERO_TEXT = '#ffffff';
const CARD_OVERLAP = 72;

function makeStyles(theme: AppTheme, scale: number) {
  const ms = (n: number) => Math.round(n * scale);
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: theme.background },
    statusBarBackdrop: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      backgroundColor: theme.background,
    },
    scroll: { flex: 1 },
    scrollContent: { paddingBottom: 24 },
    hero: {
      backgroundColor: theme.primary,
      paddingBottom: 20 + CARD_OVERLAP,
    },
    // Matches QuickStepLayout's scrollContent padding, so the title lands
    // where the later steps' titles do.
    heroBody: { paddingHorizontal: 20, paddingTop: 16 },
    title: {
      fontSize: ms(38),
      lineHeight: ms(40),
      fontWeight: '800',
      letterSpacing: -1.2,
      color: HERO_TEXT,
    },
    subtitle: {
      marginTop: 10,
      fontSize: 15,
      lineHeight: 21,
      color: 'rgba(255,255,255,0.88)',
    },
    paymentPromise: {
      marginTop: 8,
      fontSize: 14,
      lineHeight: 20,
      fontWeight: '600',
      color: HERO_TEXT,
    },
    card: {
      marginTop: -CARD_OVERLAP + 16,
      marginHorizontal: 16,
      backgroundColor: theme.surface,
      borderRadius: 24,
      padding: 18,
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 10 },
      shadowOpacity: theme.isDark ? 0.4 : 0.1,
      shadowRadius: 24,
      elevation: 6,
    },
    input: {
      minHeight: 64,
      padding: 0,
      color: theme.text,
      fontSize: 18,
      lineHeight: 25,
    },
    // Sits exactly where the input's own text begins (the input has no padding).
    suggestion: {
      top: 0,
      left: 0,
      right: 0,
      fontSize: 18,
      lineHeight: 25,
      color: theme.textDisabled,
    },
    error: {
      marginTop: 6,
      fontSize: 13,
      color: theme.error,
    },
    detailBlock: {
      marginTop: 12,
      paddingTop: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.border,
    },
    detailLabel: {
      fontSize: 13,
      fontWeight: '700',
      color: theme.textSecondary,
      marginBottom: 6,
    },
    exampleLabel: {
      fontSize: 12,
      fontWeight: '700',
      color: theme.primaryLight,
      marginBottom: 4,
    },
    detailInput: {
      minHeight: 48,
      padding: 0,
      color: theme.text,
      fontSize: 16,
      lineHeight: 22,
    },
    whenLabel: {
      marginTop: 14,
      marginBottom: 8,
      fontSize: 15,
      fontWeight: '700',
      color: theme.text,
    },
    // Wraps onto more lines rather than scrolling sideways, and grows with
    // the system text size (minHeight, no line cap).
    whenChips: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    whenChip: {
      minHeight: 48,
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderRadius: 24,
      borderWidth: 1.5,
      borderColor: theme.border,
      backgroundColor: theme.surface,
      justifyContent: 'center',
      maxWidth: '100%',
    },
    whenChipSelected: {
      borderColor: theme.primary,
      backgroundColor: theme.primary,
    },
    whenChipLabel: { flexShrink: 1, fontSize: 16, fontWeight: '600', color: theme.text },
    whenChipLabelSelected: { color: '#ffffff' },
    whenSet: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, marginTop: 6 },
    whenSetText: { flex: 1, fontSize: 15, lineHeight: 21, color: theme.text },
    whenSetRemove: { fontSize: 15, fontWeight: '700', color: theme.primaryLight },
    cardFooter: {
      marginTop: 14,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    // The only thing that says why Next is still grey ("5 more letters"), so
    // it is body-size and full-contrast. At 13px secondary grey it went
    // unread, by older posters on tablets above all (report 2026-12-16).
    cardHint: {
      flex: 1,
      marginRight: 12,
      fontSize: 15,
      lineHeight: 20,
      fontWeight: '600',
      color: theme.text,
    },
    // After a tap on the disabled Next: the same line, louder.
    cardHintBlocked: {
      fontSize: 16,
      lineHeight: 21,
      fontWeight: '700',
      color: theme.text,
    },
    pinnedFooter: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 20,
      paddingVertical: 10,
      backgroundColor: theme.surface,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.border,
    },
    nextButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: 48,
      paddingHorizontal: 22,
      borderRadius: 24,
      backgroundColor: theme.surfaceSecondary,
    },
    nextButtonEnabled: { backgroundColor: theme.primary },
    nextLabel: { fontSize: 16, fontWeight: '700', color: theme.textSecondary },
    nextLabelEnabled: { color: '#ffffff' },
    listHeader: {
      marginTop: 28,
      marginHorizontal: 20,
      marginBottom: 6,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    listTitle: {
      fontSize: 15,
      fontWeight: '700',
      color: theme.text,
    },
    listLink: {
      fontSize: 13,
      fontWeight: '600',
      color: theme.primaryLight,
      textDecorationLine: 'underline',
    },
    list: { marginHorizontal: 20 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: 12,
    },
    rowDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.border,
    },
    rowIcon: {
      width: 40,
      height: 40,
      borderRadius: 12,
      // ~10% tint of the brand green over whatever the screen colour is.
      backgroundColor: theme.isDark ? withAlpha(theme.primary, 0.14) : withAlpha(theme.primary, 0.1),
      alignItems: 'center',
      justifyContent: 'center',
      marginRight: 14,
    },
    rowTitle: {
      flex: 1,
      fontSize: 16,
      fontWeight: '500',
      color: theme.text,
    },
    rowAmount: {
      marginLeft: 12,
      fontSize: 16,
      fontWeight: '700',
      color: theme.primaryLight,
    },
  });
}
