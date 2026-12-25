import { ztteam_formatFbCaption, ztteam_stripHighlightMarkers } from './ztteam_fb_caption.util';

const S = (n: number) =>
  Array.from({ length: n }, (_, i) => `Sentence number ${i + 1} tells a part of the story here.`).join(' ');

describe('ztteam_formatFbCaption', () => {
  it('shortens long ColdCase story into a 2-sentence non-spoiler teaser without link', () => {
    const body = `In 1944, a German unit blew a bridge and waited. [[By morning, tanks were rolling across a new structure.]] ${S(8)}`;
    const raw = [
      'DORSET 1941',
      "The Germans knew the bridge design. They couldn't understand how it got there.",
      'Dorset 1941 — The bridge that defied enemy arithmetic',
      body,
      'The Germans were still calculating when the war ended.',
      'See more in the comments section below 👇',
      '#History #WWII',
    ].join('\n\n');

    const out = ztteam_formatFbCaption(raw);
    expect(out).not.toContain('defied enemy arithmetic');
    expect(out).not.toMatch(/\[\[|\]\]/);
    expect(out).not.toContain('Sentence number 1');
    expect(out).not.toContain('Sentence number 5');
    expect(out.startsWith('DORSET 1941\n\nThe Germans knew the bridge design.')).toBe(true);
    expect(out).toContain(
      'In 1944, a German unit blew a bridge and waited. By morning, tanks were rolling across a new structure...',
    );
    expect(out).toContain('Full story in the comments 👇');
    expect(out.endsWith('#History #WWII')).toBe(true);
  });

  it('switches CTA to click-the-link and compacts label+headline when link is attached on top', () => {
    const body = `In March 1945, Colonel Patterson ran Camp Ko with strict order. [[A telegram arrived from the War Department.]] ${S(8)}`;
    const raw = [
      '🔥 Read the full story: https://history.imsb.info/54003/',
      'MISSISSIPPI 1945',
      'He Tore Up a War Department Order, and No One Stopped Him',
      "Camp Ko, Mississippi 1945 — A commander's quiet defiance",
      body,
      'What happened next stayed secret for decades.',
      'See more in the comments section below 👇',
      '#History #WWII',
    ].join('\n\n');

    const out = ztteam_formatFbCaption(raw);
    expect(out.startsWith('🔥 Read the full story: https://history.imsb.info/54003/\n\nMISSISSIPPI 1945 — He Tore Up')).toBe(true);
    expect(out).not.toContain("commander's quiet defiance");
    expect(out).not.toContain('Sentence number 1');
    expect(out).not.toContain('comments section');
    expect(out).toContain('👉 Click the link above to read the full story.');
    expect(out.endsWith('#History #WWII')).toBe(true);
    expect(out.length).toBeLessThan(450);
  });

  it('accepts labels like "1970s AUTO HISTORY" and keeps short body intact', () => {
    const raw = ['1970s AUTO HISTORY', 'Headline?', '1970s Muscle Car Massacre — 20 Legends That Rose and Fell', 'Body.', '#Cars'].join('\n\n');
    expect(ztteam_formatFbCaption(raw)).toBe(['1970s AUTO HISTORY', 'Headline?', 'Body.', '#Cars'].join('\n\n'));
  });

  it('shortens generic WordPress-synced long captions without exposing full excerpt', () => {
    const raw = [
      'THE SECRET BEHIND THE IRON CURTAIN',
      `First opening fact here. Second intriguing setup sentence here. ${S(6)}`,
      '...Full story in the comments',
    ].join('\n\n');

    const out = ztteam_formatFbCaption(raw);
    expect(out).toContain('THE SECRET BEHIND THE IRON CURTAIN');
    expect(out).toContain('First opening fact here. Second intriguing setup sentence here...');
    expect(out).not.toContain('Sentence number 1');
    expect(out.endsWith('Full story in the comments 👇')).toBe(true);
  });

  it('keeps short single-block captions and empty input unchanged', () => {
    expect(ztteam_formatFbCaption('')).toBe('');
    expect(ztteam_formatFbCaption('One. Two. Three. Four.')).toBe('One. Two. Three. Four.');
  });

  it('strips markers', () => {
    expect(ztteam_stripHighlightMarkers('a [[b]] c [[d')).toBe('a b c d');
  });
});

