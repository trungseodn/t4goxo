import { ztteam_formatFbCaption, ztteam_stripHighlightMarkers } from './ztteam_fb_caption.util';

const S = (n: number) =>
  Array.from({ length: n }, (_, i) => `Sentence number ${i + 1} tells a part of the story here.`).join(' ');

describe('ztteam_formatFbCaption', () => {
  it('drops the repeated banner line, strips [[ ]] and splits the long body', () => {
    const body = `First line. [[Second line is key.]] ${S(7)}`;
    const raw = [
      'VIETNAM 1968',
      "A woodcutter's saw, a hidden grenade, and a patrol that changed everything",
      "VIETNAM 1968 Cold Case — An SAS Veteran's Untold Story of Ambush and Survival",
      body,
      'Cliffhanger here.\n\nSee more in the comments section below 👇',
      '#History #WWII',
    ].join('\n\n');
    const out = ztteam_formatFbCaption(raw);
    expect(out).not.toContain('Cold Case —');
    expect(out).not.toMatch(/\[\[|\]\]/);
    expect(out.startsWith('VIETNAM 1968\n\nA woodcutter')).toBe(true);
    expect(out).toContain('First line. Second line is key. Sentence number 1 tells a part of the story here.\n\nSentence number 2');
    expect(out.endsWith('See more in the comments section below 👇\n\n#History #WWII')).toBe(true);
  });

  it('accepts labels like "1970s AUTO HISTORY"', () => {
    const raw = ['1970s AUTO HISTORY', 'Headline?', '1970s Muscle Car Massacre — 20 Legends That Rose and Fell', 'Body.', '#Cars'].join('\n\n');
    expect(ztteam_formatFbCaption(raw)).toBe(['1970s AUTO HISTORY', 'Headline?', 'Body.', '#Cars'].join('\n\n'));
  });

  it('handles a link line placed before the caption', () => {
    const raw = ['Read the full story: https://x.com/a?utm=1', 'TEXAS 1986', 'Headline', 'TEXAS 1986 — Banner', 'Body.', '#Tag'].join('\n\n');
    expect(ztteam_formatFbCaption(raw)).toBe(['Read the full story: https://x.com/a?utm=1', 'TEXAS 1986', 'Headline', 'Body.', '#Tag'].join('\n\n'));
  });

  it('leaves captions without the label/banner layout alone (apart from [[ ]])', () => {
    const raw = 'THE TITLE IN CAPS\n\nSome intro — with a dash\n\nPart one. [[Key.]]\n\nRead more in comments';
    expect(ztteam_formatFbCaption(raw)).toBe('THE TITLE IN CAPS\n\nSome intro — with a dash\n\nPart one. Key.\n\nRead more in comments');
  });

  it('keeps short paragraphs and empty input', () => {
    expect(ztteam_formatFbCaption('')).toBe('');
    expect(ztteam_formatFbCaption('One. Two. Three. Four.')).toBe('One. Two. Three. Four.');
  });

  it('strips markers', () => {
    expect(ztteam_stripHighlightMarkers('a [[b]] c [[d')).toBe('a b c d');
  });
});
