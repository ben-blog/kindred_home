import { bundledCanon } from '../../../lib/canon-files.js';
import { staticGallery } from '../../../lib/world/gallery-static.js';
import { handleAlbumLike } from '../../../lib/world/album-like.js';

export const prerender = false;
function handle(context) {
  return handleAlbumLike(context.request, { canon: bundledCanon(), staticGallery });
}
export {
  handle as POST,
  handle as GET,
  handle as PUT,
  handle as PATCH,
  handle as DELETE,
  handle as OPTIONS,
};
