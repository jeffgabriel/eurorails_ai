import { assetUrl } from '../utils/assetUrl';

describe('assetUrl', () => {
  const versions = { '/assets/map.png': '3f2a9c1b77aa', '/assets/loads/Beer.svg': '0011223344ff' };

  it('adds the content hash of a known file as a version query', () => {
    expect(assetUrl('/assets/map.png', versions)).toBe('/assets/map.png?v=3f2a9c1b77aa');
    expect(assetUrl('/assets/loads/Beer.svg', versions)).toBe('/assets/loads/Beer.svg?v=0011223344ff');
  });

  it('returns a path with no known version unchanged', () => {
    expect(assetUrl('/assets/new-art.png', versions)).toBe('/assets/new-art.png');
  });

  it('returns the path unchanged outside a webpack build', () => {
    // __ASSET_VERSIONS__ is only defined by webpack's DefinePlugin.
    expect(assetUrl('/assets/map.png')).toBe('/assets/map.png');
  });
});
