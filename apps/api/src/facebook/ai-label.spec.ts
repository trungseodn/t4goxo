/** linkedom chỉ có bản ESM, Jest không nạp được và test này không dùng tới */
jest.mock('linkedom', () => ({ parseHTML: jest.fn() }));

import { of, throwError } from 'rxjs';
import { ZTTeamFacebookService } from './facebook.service';

const page = { name: 'P', fb_page_id: '111', page_token_encrypted: 'tok' };

function make(http: any): any {
  const s: any = Object.create(ZTTeamFacebookService.prototype);
  Object.assign(s, { httpService: http, logger: { log: jest.fn(), error: jest.fn() }, AI_LABEL_API_VERSION: 'v27.0' });
  return s;
}

describe('ztteam_applyAiLabel', () => {
  it('resolves the post of a video and labels it, retrying while it is not ready', async () => {
    const get = jest.fn().mockReturnValueOnce(of({ data: { id: '9' } })).mockReturnValue(of({ data: { post_id: '222' } }));
    const post = jest.fn().mockReturnValue(of({ data: { success: true } }));
    expect(await make({ get, post }).ztteam_applyAiLabel(page, { videoId: '9' }, [0, 0])).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('https://graph.facebook.com/v27.0/111_222');
    expect(post.mock.calls[0][1].toString()).toBe('is_ai_generated=true&access_token=tok');
  });
  it('uses the photo post id as is', async () => {
    const post = jest.fn().mockReturnValue(of({ data: { success: true } }));
    expect(await make({ get: jest.fn(), post }).ztteam_applyAiLabel(page, { postId: '111_333' }, [0])).toBe(true);
    expect(post.mock.calls[0][0]).toContain('/111_333');
  });
  it('never throws and logs when Facebook keeps failing or no id is given', async () => {
    const post = jest.fn().mockReturnValue(throwError(() => new Error('boom')));
    const s = make({ get: jest.fn(), post });
    expect(await s.ztteam_applyAiLabel(page, { postId: '1_2' }, [0, 0])).toBe(false);
    expect(post).toHaveBeenCalledTimes(2);
    expect(await s.ztteam_applyAiLabel(page, {}, [0])).toBe(false);
    expect(s.logger.error).toHaveBeenCalledTimes(2);
  });
});

import { ztteam_cleanFbCaption } from './facebook.service';
describe('ztteam_cleanFbCaption', () => {
  it('removes highlight markers but keeps the text', () => {
    expect(ztteam_cleanFbCaption('A. [[He died four days later.]] B [[x\ny]] C')).toBe('A. He died four days later. B x\ny C');
  });
  it('drops stray brackets left by cut-off text and handles empty input', () => {
    expect(ztteam_cleanFbCaption('start [[cut off')).toBe('start cut off');
    expect(ztteam_cleanFbCaption('')).toBe('');
  });
});
