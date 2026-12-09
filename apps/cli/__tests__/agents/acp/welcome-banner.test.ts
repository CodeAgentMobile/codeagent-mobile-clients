import { describe, it, expect, vi, afterEach } from 'vitest';

import { bannerTitle, bannerLocation, buildBannerSubtitle } from '../../../src/agents/acp/runner';
import { _onboardingSeam } from '../../../src/agents/acp/onboarding';

afterEach(() => vi.restoreAllMocks());

describe('bannerTitle', () => {
  it('greets a BRAND-NEW conversation with "Welcome!"', () => {
    // Live bug: two first-time users were greeted with "Welcome back!" on the
    // very first session they ever opened.
    expect(bannerTitle(false)).toBe('Welcome!');
  });

  it('only says "Welcome back!" when a prior conversation was actually resumed', () => {
    expect(bannerTitle(true)).toBe('Welcome back!');
  });
});

describe('bannerLocation', () => {
  it('never surfaces the raw self-hosted cwd', () => {
    // The observed card literally read `/home/box/.codeam/self-hosted/<uuid>`.
    vi.spyOn(_onboardingSeam, 'gitRemoteUrl').mockReturnValue(
      'https://github.com/acme/widgets.git',
    );
    const line = bannerLocation(
      '/home/box/.codeam/self-hosted/3f9a1c02-aaaa-bbbb-cccc-ddddeeeeffff',
    );

    expect(line).toBe('Ready in widgets');
    expect(line).not.toContain('/home/box');
    expect(line).not.toContain('.codeam');
    expect(line).not.toContain('self-hosted');
  });

  it('never surfaces a UUID clone directory when there is no git remote', () => {
    vi.spyOn(_onboardingSeam, 'gitRemoteUrl').mockReturnValue(null);
    const line = bannerLocation('/workspaces/a2480d74-aaa4-442d-91cc-2a6c595b3560');

    expect(line).toBe('Ready in this project');
    expect(line).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it('uses the checkout directory name when it is a real repo name', () => {
    vi.spyOn(_onboardingSeam, 'gitRemoteUrl').mockReturnValue(null);
    expect(bannerLocation('/workspaces/join-the-queue')).toBe('Ready in join-the-queue');
  });

  it('degrades to a generic label rather than an empty line', () => {
    vi.spyOn(_onboardingSeam, 'gitRemoteUrl').mockReturnValue(null);
    expect(bannerLocation('')).toBe('Ready in this project');
  });
});

describe('buildBannerSubtitle — plain words, never a raw model id', () => {
  it('renders "<agent> · <model> · <tier>" for well-formed values', () => {
    expect(buildBannerSubtitle('codex', 'gpt-5', 'plus')).toBe('Codex CLI · gpt-5 · plus');
  });

  it('prefers the human model label over the raw id', () => {
    expect(buildBannerSubtitle('cursor', 'default[]', undefined, 'Auto')).toBe(
      'Cursor Agent · Auto',
    );
  });

  it('drops Cursor\'s "default[]" placeholder — the "Cursor Agent · default[]" bug', () => {
    expect(buildBannerSubtitle('cursor', 'default[]', undefined)).toBe('Cursor Agent');
  });

  it('drops a bare "default" model and an EMPTY-ARRAY tier without a dangling separator', () => {
    const out = buildBannerSubtitle('cursor', 'default', [] as unknown as string);
    expect(out).toBe('Cursor Agent');
    expect(out).not.toMatch(/·\s*$/);
  });

  it('strips a bracketed parameter suffix from a real model id', () => {
    expect(buildBannerSubtitle('cursor', 'gpt-5[reasoning=high]', undefined)).toBe(
      'Cursor Agent · gpt-5',
    );
  });

  it('falls back to the raw id when the label is itself a placeholder', () => {
    expect(buildBannerSubtitle('codex', 'gpt-5', undefined, 'default')).toBe('Codex CLI · gpt-5');
  });

  it('never renders a stringified array, an empty id or a bare hex id', () => {
    expect(buildBannerSubtitle('cursor', ['default'] as unknown as string, undefined)).toBe(
      'Cursor Agent',
    );
    expect(buildBannerSubtitle('cursor', '   ', undefined)).toBe('Cursor Agent');
    expect(buildBannerSubtitle('cursor', '[]', undefined)).toBe('Cursor Agent');
    expect(buildBannerSubtitle('claude', 'abcdef1234', undefined)).toBe('Claude Code');
  });

  it('never falls back to "ACP · <session id>" when there is no model', () => {
    const out = buildBannerSubtitle('claude', undefined, undefined);
    expect(out).toBe('Claude Code');
    expect(out).not.toContain('ACP');
  });
});
