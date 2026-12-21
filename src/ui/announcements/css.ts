import { c, u } from '../units.js';

/** The launch window (a carousel of pages) and the "Announcements" section, drawn on the page. */
export const ANNOUNCEMENT_CSS = `
.ann { position: relative; box-sizing: border-box; width: min(${u(400)}, 100%); max-height: calc(100dvh - ${u(32)}); display: flex; flex-direction: column; background: ${c('surface')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius, ${u(18)}); box-shadow: ${c('shadow')}; overflow: hidden; }
.ann .viewport { flex: none; display: flex; overflow: hidden; touch-action: pan-y; transition: height .3s cubic-bezier(.2,.7,.2,1); }
.ann .track { display: flex; align-items: flex-start; width: 100%; height: 100%; transition: transform .3s cubic-bezier(.2,.7,.2,1); }
.ann .track.drag { transition: none; }
.ann .page { flex: 0 0 100%; min-width: 0; max-height: 100%; display: flex; flex-direction: column; min-height: 0; }
.ann .pic, .box .pic { flex: none; position: relative; margin: 0; width: 100%; max-height: 32dvh; overflow: hidden; background: ${c('raised')}; }
.ann .pic img, .box .pic img { display: block; width: 100%; height: 100%; object-fit: cover; }
.ann .pic.loading, .box .pic.loading { background: linear-gradient(100deg, ${c('sk')} 30%, ${c('sk-hi')} 50%, ${c('sk')} 70%); background-size: 300% 100%; animation: kw-sk 1.3s linear infinite; }
@keyframes kw-sk { from { background-position: 100% 0; } to { background-position: -50% 0; } }
.ann .text { flex: 0 1 auto; min-height: 0; overflow: auto; padding: ${u(20)} ${u(24)} ${u(4)}; }
.ann .text.scrolls { -webkit-mask-image: linear-gradient(#000 calc(100% - ${u(28)}), transparent); mask-image: linear-gradient(#000 calc(100% - ${u(28)}), transparent); padding-bottom: ${u(20)}; }
.ann .page.nopic .text { padding-top: ${u(24)}; }
.ann .page.nopic h2 { padding-right: ${u(40)}; }
.ann h2, .box h2 { font-size: ${u(20)}; line-height: 1.25; font-weight: 650; letter-spacing: -.012em; margin: 0 0 ${u(8)}; color: ${c('text')}; }
.ann .body, .box .body { margin: 0; white-space: pre-line; overflow-wrap: anywhere; color: ${c('text')}; font-size: ${u(15)}; }
.ann .act { flex: none; padding: ${u(14)} ${u(24)} 0; }
.ann.single .act { padding-bottom: ${u(24)}; }
.ann.single .page:not(:has(.act)) .text { padding-bottom: ${u(24)}; }
.ann:not(.single) .page:not(:has(.act)) .text { padding-bottom: ${u(6)}; }
.ann .primary, .box .primary { position: relative; min-height: ${u(48)}; font-size: ${u(15.5)}; }
.ann .primary:disabled, .box .primary:disabled { opacity: 1; background: ${c('raised')}; color: ${c('muted')}; }
.ann .primary.busy > :not(.spin), .box .primary.busy > :not(.spin) { visibility: hidden; }
.ann .spin, .box .spin { position: absolute; left: 50%; top: 50%; width: ${u(20)}; height: ${u(20)}; margin: ${u(-10)} 0 0 ${u(-10)}; border-radius: 50%; border: ${u(2.5)} solid currentColor; border-right-color: transparent; animation: kw-spin .8s linear infinite; box-sizing: border-box; }
@keyframes kw-spin { to { transform: rotate(360deg); } }
.ann .hint, .box .hint { margin: ${u(8)} 0 0; color: ${c('muted')}; font-size: ${u(14)}; text-align: center; }
.ann .x { position: absolute; top: ${u(12)}; right: ${u(12)}; z-index: 2; width: ${u(38)}; min-height: 0; height: ${u(38)}; padding: 0; border-radius: 50%; border: 1px solid ${c('line')}; background: ${c('chip')}; color: ${c('text')}; box-shadow: 0 1px ${u(4)} rgba(0,0,0,.12); }
.ann .nav { flex: none; display: flex; align-items: center; justify-content: space-between; padding: ${u(14)} ${u(12)} ${u(12)}; }
.ann .arrow { width: auto; min-width: ${u(44)}; min-height: 0; height: ${u(44)}; padding: 0 ${u(10)}; border-radius: ${u(22)}; border: 1px solid ${c('line')}; background: transparent; color: ${c('text')}; }
.ann .arrow[aria-hidden="true"] { visibility: hidden; }
.ann .x:hover, .ann .arrow:hover { background: ${c('raised')}; }
.ann .dots { display: flex; gap: ${u(6)}; }
.ann .dot { width: ${u(8)}; height: ${u(8)}; border-radius: ${u(4)}; background: ${c('dot')}; transition: width .25s, background .25s; }
.ann .dot.on { width: ${u(22)}; background: ${c('mark')}; }
.ann .notice { flex: none; display: flex; gap: ${u(10)}; align-items: center; margin: ${u(14)} ${u(16)} 0; padding: ${u(10)} ${u(14)}; border-radius: ${u(12)}; background: ${c('danger-soft')}; color: ${c('text')}; font-size: ${u(14)}; }
.ann .notice svg, .toast .gone { flex: none; color: ${c('danger')}; }
.glyph { display: inline-grid; place-items: center; min-width: ${u(28)}; height: ${u(28)}; padding: 0 ${u(8)}; box-sizing: border-box; border-radius: ${u(14)}; background: ${c('text')}; color: ${c('surface')}; font-size: ${u(14)}; font-weight: 700; letter-spacing: .02em; }
.primary .glyph { background: ${c('accent-ink')}; color: ${c('accent')}; }
.primary:disabled .glyph { background: ${c('muted')}; color: ${c('surface')}; }
.pad .arrow { border-color: transparent; padding: 0 ${u(4)}; }
.ann svg.i20, .box svg.i20 { width: ${u(20)}; height: ${u(20)}; }
.ann svg.i22 { width: ${u(22)}; height: ${u(22)}; }
.ann svg.i16, .box svg.i16 { width: ${u(16)}; height: ${u(16)}; }
.ann svg.i18, .box svg.i18 { width: ${u(18)}; height: ${u(18)}; }
.box { box-sizing: border-box; width: min(${u(500)}, 100%); min-height: min(${u(420)}, calc(100dvh - ${u(32)})); max-height: min(${u(540)}, calc(100dvh - ${u(32)})); display: flex; flex-direction: column; background: ${c('surface')}; border: 1px solid ${c('line')}; border-radius: var(--kw-radius, ${u(18)}); box-shadow: ${c('shadow')}; overflow: hidden; }
.ann:focus, .box:focus { outline: none; }
.box.bare { min-height: 0; }
.box .head { flex: none; display: flex; align-items: center; gap: ${u(6)}; min-height: ${u(64)}; padding: ${u(12)} ${u(12)} ${u(12)} ${u(24)}; border-bottom: 1px solid ${c('line')}; box-sizing: border-box; }
.box .head.sub { padding-left: ${u(12)}; }
.box .head h1 { flex: 1; margin: 0; font-size: ${u(18)}; font-weight: 650; letter-spacing: -.01em; color: ${c('text')}; }
.box .ib { width: ${u(40)}; min-height: 0; height: ${u(40)}; padding: 0; border-radius: 50%; background: transparent; color: ${c('text')}; }
.box .ib:hover { background: ${c('raised')}; }
.box .stale { flex: none; display: flex; gap: ${u(10)}; align-items: center; padding: ${u(10)} ${u(24)}; background: ${c('raised')}; color: ${c('muted')}; font-size: ${u(14)}; border-bottom: 1px solid ${c('line')}; }
.box .list { flex: 1 1 auto; min-height: 0; overflow: auto; margin: 0; padding: ${u(6)} 0; list-style: none; }
.box .row { position: relative; justify-content: flex-start; gap: ${u(14)}; width: 100%; min-height: 0; padding: ${u(12)} ${u(24)}; border: 0; border-radius: 0; background: transparent; color: ${c('text')}; font-weight: 400; text-align: left; }
.box .row:hover { background: ${c('hover')}; }
.box .row:focus-visible { outline-offset: ${u(-2)}; border-radius: ${u(10)}; }
.box .thumb { flex: none; width: ${u(72)}; height: ${u(44)}; border-radius: ${u(8)}; overflow: hidden; background: ${c('raised')}; color: ${c('muted')}; display: grid; place-items: center; }
.box .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.box .tt { flex: 1; min-width: 0; display: grid; gap: ${u(2)}; }
.box .tt b { font-weight: 500; font-size: ${u(15)}; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.box .row.unread .tt b { font-weight: 650; }
.box .tt small, .box time { color: ${c('muted')}; font-size: ${u(14)}; }
.box .udot { flex: none; width: ${u(9)}; height: ${u(9)}; border-radius: 50%; background: ${c('mark')}; }
.box .row:not(.unread) .udot { visibility: hidden; }
.box .empty { flex: 1; display: grid; place-items: center; color: ${c('muted')}; padding: ${u(48)} ${u(24)}; font-size: ${u(15)}; }
.box .read { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 ${u(24)} ${u(24)}; }
.box .read .pic { margin: ${u(20)} 0 ${u(18)}; border-radius: ${u(12)}; max-height: 26dvh; }
.box .read h2 { margin-top: ${u(20)}; }
.box .read .pic + h2 { margin-top: 0; }
.box time { display: block; margin: ${u(-2)} 0 ${u(12)}; }
.box .foot { flex: none; padding: ${u(14)} ${u(24)} ${u(18)}; border-top: 1px solid ${c('line')}; }
`;

