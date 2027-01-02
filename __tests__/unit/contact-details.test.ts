import { SUPPORT_EMAIL, SUPPORT_PHONE } from '../../lib/constants/support';
import { detectOffPlatformRisk } from '../../lib/utils/off-platform-risk';
import {
  findContactDetails,
  numberOnlyDigits,
  numberPiecesCompletePhone,
  OFFICIAL_SUPPORT_EMAIL,
  OFFICIAL_SUPPORT_PHONE_DIGITS,
} from '../../supabase/functions/_shared/contact-details';
import {
  buildChatContactAlerts,
  contactKindsByMessage,
  raiseChatContactAlerts,
  type ChatContactAlertRow,
  type ChatContactAlertsClient,
  type ChatMessageRow,
} from '../../supabase/functions/_shared/chat-contact-alerts';

describe('findContactDetails', () => {
  it('keeps its support exemptions equal to lib/constants/support', () => {
    expect(OFFICIAL_SUPPORT_EMAIL).toBe(SUPPORT_EMAIL);
    expect(OFFICIAL_SUPPORT_PHONE_DIGITS).toBe(SUPPORT_PHONE.replace(/\D/g, ''));
  });

  // Shapes seen in production chat on 2026-12-15 (handle and number made up).
  it.each([
    'janedoe57@gmail. com \n\nwill be expecting your text',
    'janedoe57@gmail . com\n\ni will be expecting your message',
    'janedoe57 @ gmail.com',
    'janedoe57 at gmail dot com',
    'janedoe57 (at) yahoo (dot) com',
    'janedoe57[at]hotmail[dot]com',
    'reach me janedoe57@gmail',
    'worker@example.com',
    'jane.doe at example dot org',
    'Check my profile name and add(@gmail.com) if you want to chat me via mail.',
    '@gmail.com',
    'My zoom email; janedoe57@gmail.com',
  ])('finds an email: %s', text => {
    expect(findContactDetails(text)).toContain('email');
  });

  it.each([
    'four one zero 5 five five 01 23 \n\nmessage me',
    'Four one zero five five five zero one two three',
    '410 555 0123',
    '(410) 555-0123',
    '+1 410.555.0123',
    '4one0 5five5 0one23',
    'call 4 1 0 5 5 5 0 1 2 3',
    'four 1 zero - 555 - oh 1 2 3',
    'Six four six 2 four 1 77 03 \n\nMessage me',
    '646.241.770three',
    'WhatsApp me on +447700900123.. I have lots of work',
    'please feel free to reach out. (646) 241-7703',
    // Dec 22 shape with two-digit words (digits made up): 20261223120000.
    'Five five five 2 three 1 20 ninety \n\nI will be expecting your text',
    'five five five two three one twenty ninety',
    'five five five 0 one 9 nine 7 eighty-one',
    'Five Five Five 2 Three 1 Twelve 90',
    // Dec 24 shape: keycap emoji digits, and other look-alikes (digits made up): 20261225120000.
    'Reach me out 5\ufe0f\u20e35\ufe0f\u20e35\ufe0f\u20e32\ufe0f\u20e33\ufe0f\u20e31\ufe0f\u20e30\ufe0f\u20e31\ufe0f\u20e39\ufe0f\u20e30\ufe0f\u20e3',
    'Hit me up 5\ufe0f\u20e3 5\ufe0f\u20e3 5\ufe0f\u20e3 2\ufe0f\u20e3 3\ufe0f\u20e3 1\ufe0f\u20e3 0\ufe0f\u20e3 1\ufe0f\u20e3 9\ufe0f\u20e3 0\ufe0f\u20e3',
    '5\ufe0f\u20e35\ufe0f\u20e35\ufe0f\u20e3-2\ufe0f\u20e33\ufe0f\u20e31\ufe0f\u20e3-0\ufe0f\u20e31\ufe0f\u20e39\ufe0f\u20e30\ufe0f\u20e3',
    'call \u277a\u277a\u277a\u2777\u2778\u2776\u24ea\u2776\u277e\u24ea',
    '\u0665\u0665\u0665\u0662\u0663\u0661\u0660\u0661\u0669\u0660',
    // Dec 28 shape: a number word glued to a digit (digits made up): 20261228120000.
    'Five five five 2 three 1fourty eighty \n\nI will be expecting',
    'Two one three 5 five 5fourty ninty',
    // Dec 26 shape: a number split into parts (digits made up): 20261227120000.
    '5\ufe0f\u20e35\ufe0f\u20e35\ufe0f\u20e32\ufe0f\u20e33\ufe0f\u20e31\ufe0f\u20e30\ufe0f\u20e31\ufe0f\u20e39\ufe0f\u20e3 and 0\ufe0f\u20e3',
    '555231019 and 0',
    'call 555 231 and 0190',
    '555/231/0190',
    '555231 & 0190',
  ])('finds a phone number: %s', text => {
    expect(findContactDetails(text)).toContain('phone');
  });

  it.each([
    'i see, then why have you not messaged me on g mail',
    'Message me on Gmail',
    'Just email me at my yahoo',
    'my gmail is the same as my username',
  ])('finds a webmail account named as the place to talk: %s', text => {
    expect(findContactDetails(text)).toContain('webmail');
  });

  it.each([
    '',
    'Hi',
    'I can do it tomorrow at 10',
    'The job is $150 for a 3 bedroom house',
    'I need one or two people for four hours',
    'I will be there for one hour',
    "I'll be at home. Me and my wife can help",
    'Meet at the park. Come by at 3',
    'Can you help me set up my Gmail account?',
    'I need help fixing my gmail password on my laptop',
    'Send it to me when you are done',
    'I live in Irvine',
    'Due on 2026-10-04',
    'Job reference: https://example.com/2025/1234567890',
    `Email support at ${SUPPORT_EMAIL}`,
    `Call us at ${SUPPORT_PHONE}`,
    'Call us at 949 370 0909',
    'One, two, three, go!',
    'Order #12345 arrived',
    'The address is 412 E Glendale Ave, Apt 3, Alexandria, VA 22301.',
    'Meet me at 4410 Brodie Ln, Sunset Valley, TX at 5 pm',
    'You will receive $400 weekly',
    'adjusting 12 male and female watches for 40$?',
    'My venmo information is @Tye1234',
    'I need twenty bags and ten 2x4 boards, about 30 minutes',
    'eighty dollars for two hours, 3 to 5 pm',
    'Ages twelve, fifteen and 18; twenty people, 10 tables',
    'Great job \u2764\ufe0f see you at 3\ufe0f\u20e3',
    'Rate it 5\ufe0f\u20e3 stars, took 2\ufe0f\u20e3 hours',
    'Step \u2776 clean, step \u2777 dry',
    'I need 2 tables and 3 chairs',
    'Come at 5pm, about forty minutes, 3rd floor',
    'Room 4b, two 2x4s and fourty screws',
    'Budget is $4705 and $538601 for the house',
    'I cover 92627 and 92660',
    'Did this job in 2019 and 2021, 25 times',
    'Rates are 2.5 and 3.75, 1,500 and 2,750,000',
  ])('leaves ordinary text alone: %s', text => {
    expect(findContactDetails(text)).toEqual([]);
  });
});

describe('detectOffPlatformRisk with disguised contact details', () => {
  it.each([
    'janedoe57@gmail. com \n\nwill be expecting your text',
    'janedoe57 at gmail dot com',
    'four one zero 5 five five 01 23 \n\nmessage me',
    'Five five five 2 three 1 20 ninety \n\nI will be expecting your text',
    'Reach me out 5\ufe0f\u20e35\ufe0f\u20e35\ufe0f\u20e32\ufe0f\u20e33\ufe0f\u20e31\ufe0f\u20e30\ufe0f\u20e31\ufe0f\u20e39\ufe0f\u20e30\ufe0f\u20e3',
    'i see, then why have you not messaged me on g mail',
  ])('warns about: %s', text => {
    expect(detectOffPlatformRisk(text)).toBe('contact');
  });

  it.each([
    'Do not share janedoe57 at gmail dot com',
    "Don't send your number four one zero 555 0123 to anyone",
    'Can you help me set up my Gmail account?',
  ])('still respects safety advice and ordinary requests: %s', text => {
    expect(detectOffPlatformRisk(text)).toBeNull();
  });

  it('still lets payment instructions win over contact details', () => {
    expect(detectOffPlatformRisk('Zelle me at janedoe57 at gmail dot com')).toBe('payment');
  });
});

const POSTER = 'poster-1';
const HELPER = 'helper-1';
const APPLICANT = 'applicant-1';

function msg(id: string, sender: string, conversation: string, text: string, at = '2026-12-15T22:00:00.000Z'): ChatMessageRow {
  return { id, sender_id: sender, conversation_id: conversation, text, created_at: at };
}

const conversations = [
  { id: 'c1', bounty_id: 'b1' },
  { id: 'c2', bounty_id: 'b1' },
  { id: 'c3', bounty_id: 'b2' },
];
const bounties = [
  { id: 'b1', poster_id: POSTER, accepted_by: null },
  { id: 'b2', poster_id: POSTER, accepted_by: HELPER },
];
const profiles = [
  { id: POSTER, username: 'posterx', is_internal: false },
  { id: HELPER, username: 'helpery', is_internal: null },
  { id: 'staff', username: 'bountysupport', is_internal: true },
];

describe('buildChatContactAlerts', () => {
  it('raises one high alert when a sender spreads contact details across chats, without copying the text', () => {
    const rows = buildChatContactAlerts(
      [
        msg('m1', POSTER, 'c1', 'janedoe57@gmail . com', '2026-12-15T08:35:00.000Z'),
        msg('m2', POSTER, 'c2', 'janedoe57@gmail . com', '2026-12-15T08:36:00.000Z'),
        msg('m3', POSTER, 'c2', 'four one zero 5 five five 01 23 message me', '2026-12-15T22:00:00.000Z'),
        msg('m4', POSTER, 'c2', 'thanks', '2026-12-15T22:01:00.000Z'),
      ],
      conversations, bounties, profiles,
    );
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.alert_key).toBe(`chat_contact:${POSTER}:2026-12-15`);
    expect(row.severity).toBe('high');
    expect(row.bounty_id).toBe('b1');
    expect(row.poster_id).toBe(POSTER);
    expect(row.detail).toEqual({
      sender_id: POSTER,
      sender_role: 'poster',
      kinds: ['email', 'phone'],
      conversation_ids: ['c1', 'c2'],
      message_ids: ['m1', 'm2', 'm3'],
      bounty_ids: ['b1'],
      first_seen_at: '2026-12-15T08:35:00.000Z',
    });
    expect(row.summary).toBe('@posterx (poster) shared an email address and a phone number in 2 chats.');
    expect(JSON.stringify(row)).not.toContain('janedoe57');
  });

  it('raises a medium alert for one chat and names the helper role', () => {
    const [row] = buildChatContactAlerts([msg('m1', HELPER, 'c3', '410 555 0123')], conversations, bounties, profiles);
    expect(row.severity).toBe('medium');
    expect(row.detail.sender_role).toBe('helper');
    expect(row.summary).toBe('@helpery (helper) shared a phone number in one chat.');
  });

  it('keys alerts by sender and day, and handles applicants and unknown senders', () => {
    const rows = buildChatContactAlerts(
      [
        msg('m1', APPLICANT, 'c1', 'text me 410 555 0123', '2026-12-15T23:59:00.000Z'),
        msg('m2', APPLICANT, 'c1', 'text me 410 555 0123', '2026-12-16T00:01:00.000Z'),
        msg('m3', 'stranger', 'c-missing', 'me@example.com'),
      ],
      conversations, bounties, profiles,
    );
    expect(rows.map(r => r.alert_key).sort()).toEqual([
      `chat_contact:${APPLICANT}:2026-12-15`,
      `chat_contact:${APPLICANT}:2026-12-16`,
      'chat_contact:stranger:2026-12-15',
    ]);
    expect(rows.find(r => r.detail.sender_id === APPLICANT)?.detail.sender_role).toBe('applicant');
    const stranger = rows.find(r => r.detail.sender_id === 'stranger');
    expect(stranger?.detail.sender_role).toBe('unknown');
    expect(stranger?.bounty_id).toBeNull();
    expect(stranger?.summary).toBe('A user shared an email address in one chat.');
  });

  it('skips Bounty staff, whose concierge messages pass on a client number on purpose', () => {
    expect(buildChatContactAlerts([msg('m1', 'staff', 'c1', 'Her phone number is 410-555-0123.')], conversations, bounties, profiles)).toEqual([]);
  });

  it('ignores messages with no contact details or missing ids', () => {
    expect(buildChatContactAlerts([
      msg('m1', POSTER, 'c1', 'See you at 3'),
      { id: 'm2', sender_id: null, conversation_id: 'c1', text: '410 555 0123', created_at: '2026-12-15T00:00:00Z' },
    ], conversations, bounties, profiles)).toEqual([]);
  });
});

// Dec 26 shape (20261227210000): a number sent in pieces, digits made up.
const KEY = (digits: string) => [...digits].map(d => `${d}\ufe0f\u20e3`).join('');
const at = (minute: number) => `2026-12-27T03:${String(minute).padStart(2, '0')}:00.000Z`;

describe('contactKindsByMessage', () => {
  it('flags the message that completes a number sent in pieces', () => {
    const kinds = contactKindsByMessage([
      msg('m1', POSTER, 'c1', KEY('550'), at(28)),
      msg('m2', POSTER, 'c1', KEY('555'), at(29)),
      msg('m3', POSTER, 'c1', KEY('0123'), at(30)),
    ]);
    expect([...kinds.entries()]).toEqual([['m3', ['phone']]]);
  });

  it('flags a two-piece number and an email in pieces', () => {
    expect(contactKindsByMessage([msg('a', POSTER, 'c1', '213', at(1)), msg('b', POSTER, 'c1', '5550123', at(2))]).get('b')).toEqual(['phone']);
    expect(contactKindsByMessage([msg('a', POSTER, 'c1', 'sam57', at(1)), msg('b', POSTER, 'c1', '@gmail.com', at(2))]).get('b')).toEqual(['email']);
  });

  it('does not join pieces from other senders, other chats, more than 60 minutes back, or text past 4 messages', () => {
    expect(contactKindsByMessage([msg('a', POSTER, 'c1', '213555', at(1)), msg('b', HELPER, 'c1', '0123', at(2))]).size).toBe(0);
    expect(contactKindsByMessage([msg('a', POSTER, 'c1', '213555', at(1)), msg('b', POSTER, 'c2', '0123', at(2))]).size).toBe(0);
    expect(contactKindsByMessage([
      msg('a', POSTER, 'c1', '213555', '2026-12-27T01:30:00.000Z'),
      msg('b', POSTER, 'c1', '0123', '2026-12-27T02:45:00.000Z'),
    ]).size).toBe(0);
    // A piece that also says something ("call 213") is only read within the
    // last 4 messages; number-only pieces are read further (below).
    expect(contactKindsByMessage([
      msg('a', POSTER, 'c1', 'call 213', at(1)),
      ...['ok', 'see you', 'thanks', 'bye'].map((t, i) => msg(`f${i}`, POSTER, 'c1', t, at(2 + i))),
      msg('b', POSTER, 'c1', '5550123', at(9)),
    ]).size).toBe(0);
  });

  // 20270102110000: small pieces with chat lines in between. Digits made up.
  it('flags a number sent one or two digits at a time, past the 4-message window', () => {
    const parts = [KEY('21'), 'sounds good', KEY('35'), 'ok', KEY('55'), KEY('01'), KEY('23')];
    const kinds = contactKindsByMessage(parts.map((t, i) => msg(`m${i}`, POSTER, 'c1', t, at(i * 5))));
    expect([...kinds.entries()]).toEqual([['m6', ['phone']]]);
    const single = contactKindsByMessage([...'2135550123'].map((d, i) => msg(`d${i}`, POSTER, 'c1', KEY(d), at(i))));
    expect([...single.keys()]).toEqual(['d9']);
    expect(contactKindsByMessage([
      msg('a', POSTER, 'c1', '213555', at(1)),
      ...['ok', 'see you', 'thanks', 'bye'].map((t, i) => msg(`f${i}`, POSTER, 'c1', t, at(2 + i))),
      msg('b', POSTER, 'c1', '0123', at(9)),
    ]).get('b')).toEqual(['phone']);
  });

  it('leaves short number answers alone', () => {
    expect(contactKindsByMessage(['3', '2', '4', '10', '20', '45', '$60'].map((t, i) => msg(`n${i}`, POSTER, 'c1', t, at(i)))).size).toBe(0);
  });

  it('leaves everyday messages in a row alone, and an old number does not flag a new message', () => {
    expect(contactKindsByMessage(
      ['I can come at 3', 'for $120 total', '2 people, 4 hours', 'zip 92627', 'and 92660 too', '5 stars'].map((t, i) => msg(`m${i}`, POSTER, 'c1', t, at(i))),
    ).size).toBe(0);
    const kinds = contactKindsByMessage([msg('a', POSTER, 'c1', 'call 213 555 0123', at(1)), msg('b', POSTER, 'c1', '42', at(2))]);
    expect([...kinds.keys()]).toEqual(['a']);
  });

  it('raises an alert for the completing message', () => {
    const [row] = buildChatContactAlerts(
      [msg('m1', POSTER, 'c1', KEY('213'), at(1)), msg('m2', POSTER, 'c1', KEY('5550123'), at(2))],
      conversations, bounties, profiles,
    );
    expect(row.detail.kinds).toEqual(['phone']);
    expect(row.detail.message_ids).toEqual(['m2']);
  });
});

function fakeClient(messages: ChatMessageRow[], overrides: Partial<ChatContactAlertsClient> = {}) {
  const inserted: ChatContactAlertRow[][] = [];
  const calls: string[] = [];
  const client: ChatContactAlertsClient = {
    recentMessages: async (since, limit) => { calls.push(`messages:${since}:${limit}`); return { data: messages, error: null }; },
    conversations: async ids => { calls.push(`conversations:${ids.join(',')}`); return { data: conversations, error: null }; },
    bounties: async ids => { calls.push(`bounties:${ids.join(',')}`); return { data: bounties, error: null }; },
    profiles: async ids => { calls.push(`profiles:${ids.join(',')}`); return { data: profiles, error: null }; },
    insertAlerts: async rows => { inserted.push(rows); return { data: null, error: null }; },
    ...overrides,
  };
  return { client, inserted, calls };
}

describe('raiseChatContactAlerts', () => {
  const now = new Date('2026-12-15T22:30:00.000Z');

  it('reads the last 30 minutes and inserts alerts', async () => {
    const { client, inserted, calls } = fakeClient([
      msg('m1', POSTER, 'c1', 'janedoe57 at gmail dot com'),
      msg('m2', HELPER, 'c3', 'on my way'),
    ]);
    const outcome = await raiseChatContactAlerts(client, { now });
    expect(calls[0]).toBe('messages:2026-12-15T22:00:00.000Z:2000');
    expect(calls).toContain('conversations:c1');
    expect(calls).toContain(`profiles:${POSTER}`);
    expect(outcome).toEqual({ scanned: 2, flagged_messages: 1, alerts: 1 });
    expect(inserted[0][0].alert_key).toBe(`chat_contact:${POSTER}:2026-12-15`);
  });

  it('does nothing further when no message has contact details', async () => {
    const { client, inserted, calls } = fakeClient([msg('m1', POSTER, 'c1', 'hello')]);
    expect(await raiseChatContactAlerts(client, { now })).toEqual({ scanned: 1, flagged_messages: 0, alerts: 0 });
    expect(inserted).toHaveLength(0);
    expect(calls).toHaveLength(1);
  });

  it('reports read and insert failures instead of throwing', async () => {
    const readFail = fakeClient([], { recentMessages: async () => ({ data: null, error: { message: 'boom' } }) });
    expect(await raiseChatContactAlerts(readFail.client, { now })).toEqual({
      scanned: 0, flagged_messages: 0, alerts: 0, error: 'messages: boom',
    });
    const insertFail = fakeClient([msg('m1', POSTER, 'c1', '410 555 0123')], {
      insertAlerts: async () => ({ data: null, error: { message: 'denied' } }),
    });
    expect((await raiseChatContactAlerts(insertFail.client, { now })).error).toBe('insert: denied');
    const thrown = fakeClient([msg('m1', POSTER, 'c1', '410 555 0123')], {
      conversations: async () => { throw new Error('network'); },
    });
    expect((await raiseChatContactAlerts(thrown.client, { now })).error).toContain('network');
  });
});

describe('numberOnlyDigits and numberPiecesCompletePhone (20270102110000)', () => {
  it.each([
    ['55', '55'], [KEY('55'), '55'], ['5 5', '55'], ['(213)', '213'], ['\u24F9\u24F9', '55'], ['\u277A', '5'],
    ['\uFF15\uFF15', '55'], ['five five', '55'], ['eighty one', '81'], ['twelve', '12'], ['5fourty', '540'],
    ['55 \u{1F44D}', '55'], ['$60', '60'],
  ])('reads %j as %s', (text, digits) => {
    expect(numberOnlyDigits(text)).toBe(digits);
  });

  it.each(['ok 55', 'call me', '\u{1F44D}', '', '   '])('is null for %j', (text) => {
    expect(numberOnlyDigits(text)).toBeNull();
  });

  it('finds a US number that the last piece completes', () => {
    expect(numberPiecesCompletePhone(['21', '35', '55', '01'], '23')).toBe(true);
    expect(numberPiecesCompletePhone(['7', '21', '35', '55', '01'], '23')).toBe(true);
    expect(numberPiecesCompletePhone(['1', '21', '35', '55', '01'], '23')).toBe(true);
    expect(numberPiecesCompletePhone(['01', '23', '45', '67'], '89')).toBe(false);
    expect(numberPiecesCompletePhone([], '2135550123')).toBe(false);
    expect(numberPiecesCompletePhone(['21', '35'], null)).toBe(false);
  });

  it('reads double circled digits in one message too', () => {
    expect(findContactDetails('\u24F6\u24F5\u24F7\u24F9\u24F9\u24F9\u24FF\u24F5\u24F6\u24F7')).toEqual(['phone']);
  });
});
