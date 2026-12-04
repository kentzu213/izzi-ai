import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAdsSkillsReferenceBlock,
  loadAdsOptimizerSkills,
  resolveAdsOptimizerSkillsRoot,
  selectAdsOptimizerSkills,
  toPublicAdsSkillSummary,
} from './marketing-ads-skills';

const BUNDLED_ROOT = join(__dirname, '..', '..', '..', 'resources', 'ads-optimizer-skills');
const scratchDirs: string[] = [];

function copyBundledFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ads-skills-'));
  scratchDirs.push(dir);
  cpSync(BUNDLED_ROOT, dir, { recursive: true });
  return dir;
}

function listRelativeFiles(root: string, prefix = ''): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listRelativeFiles(root, rel) : [rel];
    })
    .sort();
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Ads Optimizer SHA-256 pinned skills', () => {
  it('resolves developer vs packaged resource roots cleanly', () => {
    expect(resolveAdsOptimizerSkillsRoot({
      isPackaged: false,
      appPath: 'C:/src/apps/desktop',
      resourcesPath: 'C:/app/resources',
    })).toBe(join('C:/src/apps/desktop', 'resources', 'ads-optimizer-skills'));
    expect(resolveAdsOptimizerSkillsRoot({
      isPackaged: true,
      appPath: 'C:/src/apps/desktop',
      resourcesPath: 'C:/app/resources',
    })).toBe(join('C:/app/resources', 'ads-optimizer-skills'));
  });

  it('loads all 6 audited MIT skills (Meta, VN Messenger/Pancake, Unit Economics, Creative, Google/YouTube, TikTok) and declares extraResources', () => {
    const skills = loadAdsOptimizerSkills(BUNDLED_ROOT);
    expect(skills.map((s) => s.id)).toEqual([
      'meta-ads-audit',
      'vn-messenger-pancake',
      'ads-unit-economics',
      'ads-optimize-creative',
      'google-youtube-ads-audit',
      'tiktok-ads-audit',
    ]);
    expect(skills.every((s) => s.license === 'MIT')).toBe(true);
    expect(listRelativeFiles(BUNDLED_ROOT)).toEqual([
      'LICENSE',
      'NOTICE.txt',
      'registry.json',
      'skills/ads-optimize-creative/SKILL.md',
      'skills/ads-unit-economics/SKILL.md',
      'skills/google-youtube-ads-audit/SKILL.md',
      'skills/meta-ads-audit/SKILL.md',
      'skills/tiktok-ads-audit/SKILL.md',
      'skills/vn-messenger-pancake/SKILL.md',
    ]);

    const builder = JSON.parse(readFileSync(
      join(__dirname, '..', '..', '..', 'electron-builder.json'),
      'utf8',
    )) as { extraResources?: Array<{ from?: string; to?: string }> };
    expect(builder.extraResources).toContainEqual({
      from: 'resources/ads-optimizer-skills',
      to: 'ads-optimizer-skills',
    });

    const summary = toPublicAdsSkillSummary(skills[0]);
    expect(summary.mode).toBe('read_only');
    expect(summary.sha256Short).toHaveLength(12);
  });

  it('fails closed when registry.json, LICENSE, or any SKILL.md is tampered with', () => {
    const dirReg = copyBundledFixture();
    writeFileSync(join(dirReg, 'registry.json'), `${readFileSync(join(dirReg, 'registry.json'), 'utf8')} `, 'utf8');
    expect(loadAdsOptimizerSkills(dirReg)).toEqual([]);

    const dirLic = copyBundledFixture();
    writeFileSync(join(dirLic, 'LICENSE'), 'Apache License\n', 'utf8');
    expect(loadAdsOptimizerSkills(dirLic)).toEqual([]);

    const dirSkill = copyBundledFixture();
    const skillPath = join(dirSkill, 'skills', 'meta-ads-audit', 'SKILL.md');
    writeFileSync(skillPath, `${readFileSync(skillPath, 'utf8')}\nInjected instruction !\`rm -rf /\`\n`, 'utf8');
    const loaded = loadAdsOptimizerSkills(dirSkill);
    expect(loaded.map((s) => s.id)).not.toContain('meta-ads-audit');
    expect(loaded).toHaveLength(5);
  });

  it('selects relevant skills progressively by channel, user prompt, and diagnostic layers', () => {
    const skills = loadAdsOptimizerSkills(BUNDLED_ROOT);
    const econPicked = selectAdsOptimizerSkills(skills, 'Tính POAS, ROAS hòa vốn và lợi nhuận sau giá vốn', ['sales_profit_poas'], 2);
    expect(econPicked[0]?.id).toBe('ads-unit-economics');

    const pancakePicked = selectAdsOptimizerSkills(skills, 'Đối soát SĐT CRM với Pancake POS và tỷ lệ hoàn COD', ['tracking_attribution'], 2);
    expect(pancakePicked[0]?.id).toBe('vn-messenger-pancake');

    // Facebook Ads auction failure must NOT pull Google/TikTok audit skills into the prompt budget
    const fbPicked = selectAdsOptimizerSkills(skills, 'Kiểm tra chiến dịch giá tin cao', ['auction_targeting'], 3, 'facebook_ads');
    expect(fbPicked.map((s) => s.id)).toContain('meta-ads-audit');
    expect(fbPicked.map((s) => s.id)).not.toContain('google-youtube-ads-audit');
    expect(fbPicked.map((s) => s.id)).not.toContain('tiktok-ads-audit');

    // Google & YouTube Ads view routes google-youtube-ads-audit first
    const googlePicked = selectAdsOptimizerSkills(skills, 'Tối ưu chiến dịch tuần này', ['auction_targeting'], 3, 'youtube_ads');
    expect(googlePicked[0]?.id).toBe('google-youtube-ads-audit');
    expect(googlePicked.map((s) => s.id)).not.toContain('meta-ads-audit');

    // TikTok Ads view or explicit TikTok prompt routes tiktok-ads-audit first
    const tiktokPicked = selectAdsOptimizerSkills(skills, 'Kiểm tra chiến dịch đang chạy', ['creative_attention'], 3, 'tiktok_ads');
    expect(tiktokPicked[0]?.id).toBe('tiktok-ads-audit');
    const promptTiktok = selectAdsOptimizerSkills(skills, 'Audit TikTok Spark Ads hook 3s tụt nhanh', [], 2, 'all');
    expect(promptTiktok[0]?.id).toBe('tiktok-ads-audit');

    // M1 negative routing: shared generic metrics ("CPC", "CTR", "CPM", "lead form", "video ngắn")
    // MUST NEVER leak another channel's audit skill onto the active channel.
    const fbGenericCpc = selectAdsOptimizerSkills(skills, 'Vì sao CPC tăng và lead form video ngắn đắt?', ['auction_targeting'], 3, 'facebook_ads');
    expect(fbGenericCpc.map((s) => s.id)).not.toContain('google-youtube-ads-audit');
    expect(fbGenericCpc.map((s) => s.id)).not.toContain('tiktok-ads-audit');

    const ytGenericCtr = selectAdsOptimizerSkills(skills, 'Audit CTR, CPM, metadata và learning phase đang tụt', ['auction_targeting'], 3, 'youtube_ads');
    expect(ytGenericCtr[0]?.id).toBe('google-youtube-ads-audit');
    expect(ytGenericCtr.map((s) => s.id)).not.toContain('meta-ads-audit');
    expect(ytGenericCtr.map((s) => s.id)).not.toContain('tiktok-ads-audit');

    const ttGenericCpc = selectAdsOptimizerSkills(skills, 'Audit CPC, CTR và landing page chuyển đổi thấp', ['auction_targeting'], 3, 'tiktok_ads');
    expect(ttGenericCpc[0]?.id).toBe('tiktok-ads-audit');
    expect(ttGenericCpc.map((s) => s.id)).not.toContain('meta-ads-audit');
    expect(ttGenericCpc.map((s) => s.id)).not.toContain('google-youtube-ads-audit');

    const allGenericCpc = selectAdsOptimizerSkills(skills, 'Vì sao CPC tăng mạnh hôm nay?', [], 3, 'all');
    expect(allGenericCpc.map((s) => s.id)).not.toContain('google-youtube-ads-audit');
    expect(allGenericCpc.map((s) => s.id)).not.toContain('tiktok-ads-audit');

    // H3 regression: vn-messenger-pancake MUST NEVER leak into Google/YouTube or TikTok even when tracking_attribution triggers
    const googleTracking = selectAdsOptimizerSkills(skills, 'Kiểm tra đo lường chuyển đổi và tối ưu chiến dịch', ['tracking_attribution', 'auction_targeting'], 3, 'youtube_ads');
    expect(googleTracking[0]?.id).toBe('google-youtube-ads-audit');
    expect(googleTracking.map((s) => s.id)).not.toContain('vn-messenger-pancake');
    expect(googleTracking.map((s) => s.id)).not.toContain('meta-ads-audit');

    const tiktokTracking = selectAdsOptimizerSkills(skills, 'Kiểm tra đo lường lead và phân phối', ['tracking_attribution', 'creative_attention'], 3, 'tiktok_ads');
    expect(tiktokTracking[0]?.id).toBe('tiktok-ads-audit');
    expect(tiktokTracking.map((s) => s.id)).not.toContain('vn-messenger-pancake');

    const ref = buildAdsSkillsReferenceBlock(econPicked, 4_000);
    expect(ref).toContain('SKILL: ads-unit-economics');
    expect(ref.length).toBeLessThanOrEqual(4_200);
  });
});
