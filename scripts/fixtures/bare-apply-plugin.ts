/**
 * Fixture for the loader's export unwrapping.
 *
 * `cordis-plugin-loader/lib/index.js:812 unwrapExports` takes `exports.default`
 * before reading `plugin.inject`, so a module whose default export is a bare
 * `apply` function loses its declared dependencies: the entry activates at once
 * and `ctx.tokenMeter` throws `cannot get property "tokenMeter" without inject`.
 * scripts/wiring-test.mts boots this file to keep that failure visible.
 */
export const name = 'bare-apply-probe'
export const inject = ['tokenMeter']

export function apply(ctx: any): void {
  void ctx.tokenMeter
}

export default apply
