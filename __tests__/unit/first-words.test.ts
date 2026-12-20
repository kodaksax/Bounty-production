/**
 * The first words a new person reads (#1130, #1200). Each line has to be true
 * of how the app works today, and to answer what testers asked on the spot.
 */
import { PAYOUT_SETUP_COPY } from '../../lib/strings/payoutSetup';
import { welcomeCarouselStrings } from '../../lib/strings/welcomeCarousel';

const slide = (key: string) => {
  const found = welcomeCarouselStrings.slides.find((s) => s.key === key)!;
  return `${found.headline} ${'body' in found ? found.body : ''}`;
};

it('slide 1 says what Bounty does without the other slides', () => {
  const words = slide('help');
  expect(words).toMatch(/what you need and your price/);
  expect(words).toMatch(/someone nearby does it/i);
  expect(words).toMatch(/paid when you say it's done/);
});

it('no slide says the poster pays at the end: the money is taken when they choose someone', () => {
  for (const { headline } of welcomeCarouselStrings.slides) {
    expect(headline).not.toMatch(/you don.?t pay (until|till)/i);
  }
  expect(slide('escrow')).toMatch(/secured when you accept/);
});

describe('the payout step answers what people asked', () => {
  const words = Object.values(PAYOUT_SETUP_COPY).join(' ');
  it.each([
    ['what Stripe is', /Stripe, the payment company/],
    ['whether it costs anything', /free/],
    ['whether it can wait', /later, when you have pay to move/],
    ['whether they can start without it', /You can start working now/],
    ['what happens to their pay meanwhile', /waits safely in your Bounty balance/],
  ])('%s', (_question, answer) => {
    expect(words).toMatch(answer);
  });

  it('without the words nobody understood', () => {
    expect(words).not.toMatch(/Connect|configured|escrow|payout/i);
  });
});
