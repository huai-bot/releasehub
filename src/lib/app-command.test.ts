import {describe, expect, it} from 'vitest';
import {parseCommandReply, commandSummary} from './app-command';

describe('app command suggestions', () => {
  it('normalizes a single typed operation and derives its displayed effects locally', () => {
    const add = parseCommandReply('```json\n{"action":"subscribe","repository":"https://github.com/example/demo"}\n```');
    expect(add).toEqual({action:'subscribe',repository:'example/demo'}); expect(commandSummary(add).title).toBe('订阅 example/demo');
    expect(parseCommandReply('{"action":"find","query":"  FFmpeg  "}')).toEqual({action:'find',query:'FFmpeg'});
    expect(parseCommandReply('{"action":"theme","theme":"dark"}')).toEqual({action:'theme',theme:'dark'});
  });
  it.each(['[{"action":"check_updates"}]','{"action":"check_updates","allowAutoDownload":true}','{"action":"run"}','{"action":"theme","theme":"toString"}','{"action":"subscribe","repository":"https://example.org/tool"}','{"action":"find","query":"a\\u202eb"}','just do it'])('rejects out-of-contract model output: %s', text => { expect(() => parseCommandReply(text)).toThrow(); });
});
