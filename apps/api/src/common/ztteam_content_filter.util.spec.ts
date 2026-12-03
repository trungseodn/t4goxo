import { ztteam_detectEnglish, ztteam_parseHistoryVerdict } from './ztteam_content_filter.util';

const EN =
  'In the spring of 1888, on a shipyard in Superior, Wisconsin, a crew of immigrant riveters began assembling a hull unlike anything the lakes had seen. The men who worked there were paid by the rivet, and they knew that the ship would either make their fortune or be the end of the yard. ';
const SAMPLES: Record<string, string> = {
  vi: 'Năm 1945, quân đội Đồng minh tiến vào nước Đức và phát hiện hàng nghìn máy bay bị bỏ lại trên các sân bay. Những người lính không thể tin vào mắt mình khi nhìn thấy các loại máy bay phản lực hiện đại nhất thời bấy giờ. ',
  es: 'En la primavera de 1945, las tropas aliadas entraron en Alemania y encontraron miles de aviones abandonados en los aeródromos. Los soldados no podían creer lo que veían cuando descubrieron los primeros aviones a reacción de la guerra. ',
  fr: "Au printemps 1945, les troupes alliées entrèrent en Allemagne et trouvèrent des milliers d'avions abandonnés sur les aérodromes. Les soldats ne pouvaient pas croire ce qu'ils voyaient lorsqu'ils découvrirent les premiers avions à réaction. ",
  de: 'Im Frühjahr 1945 marschierten die alliierten Truppen in Deutschland ein und fanden Tausende verlassener Flugzeuge auf den Flugplätzen. Die Soldaten konnten nicht glauben, was sie sahen, als sie die ersten Düsenflugzeuge entdeckten. ',
  pt: 'Na primavera de 1945, as tropas aliadas entraram na Alemanha e encontraram milhares de aviões abandonados nos aeródromos. Os soldados não podiam acreditar no que viam quando descobriram os primeiros aviões a jato da guerra. ',
  nl: 'In het voorjaar van 1945 trokken de geallieerde troepen Duitsland binnen en vonden duizenden verlaten vliegtuigen op de vliegvelden. De soldaten konden niet geloven wat ze zagen toen ze de eerste straalvliegtuigen ontdekten. ',
  id: 'Pada musim semi tahun 1945, pasukan Sekutu memasuki Jerman dan menemukan ribuan pesawat yang ditinggalkan di lapangan terbang. Para prajurit tidak percaya dengan apa yang mereka lihat ketika menemukan pesawat jet pertama. ',
  mn: 'Холбоотны цэргүүд 1945 оны хавар Герман руу орж ирээд нисэх онгоцны буудлууд дээр хаягдсан мянга мянган онгоцыг олжээ. Цэргүүд анхны тийрэлтэт онгоцыг хараад нүдэндээ итгэж чадахгүй байв. ',
  ja: '一九四五年の春、連合軍はドイツに進軍し、飛行場に放置された何千機もの航空機を発見した。兵士たちは最初のジェット機を見つけたとき、自分の目を信じることができなかった。',
};

describe('ztteam_detectEnglish', () => {
  it('accepts English', () => {
    expect(ztteam_detectEnglish(EN.repeat(4)).isEnglish).toBe(true);
  });
  it.each(Object.entries(SAMPLES))('rejects %s', (_lang, text) => {
    expect(ztteam_detectEnglish(text.repeat(5)).isEnglish).toBe(false);
  });
  it('accepts English with a short foreign quote', () => {
    expect(ztteam_detectEnglish(EN.repeat(8) + SAMPLES.fr).isEnglish).toBe(true);
  });
  it('rejects an article that is half translated', () => {
    expect(ztteam_detectEnglish(EN.repeat(8) + SAMPLES.es.repeat(8)).isEnglish).toBe(false);
  });
  it('rejects empty text', () => {
    expect(ztteam_detectEnglish('').isEnglish).toBe(false);
  });
});

describe('ztteam_parseHistoryVerdict', () => {
  it('parses fenced JSON', () => {
    const v = ztteam_parseHistoryVerdict('```json\n{"is_english":true,"is_history":false,"reason":"workplace drama"}\n```');
    expect(v).toEqual({ isEnglish: true, isHistory: false, reason: 'workplace drama' });
  });
  it.each(['', 'yes', '{"is_history":"true","is_english":true}', '{"is_history":true}', '{"ok":word}'])(
    'throws instead of guessing on %j',
    (raw) => {
      expect(() => ztteam_parseHistoryVerdict(raw)).toThrow();
    },
  );
});
