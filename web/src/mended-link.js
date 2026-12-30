// Some chats write the # of a share link as %23, and then the browser asks for a page that does not exist.
const [before, ...after] = location.pathname.split(/%23/i);
if (after.length) location.replace(`${location.origin}${before.replace(/^\/+/, '/')}#${after.join('%23')}${location.search}`);
