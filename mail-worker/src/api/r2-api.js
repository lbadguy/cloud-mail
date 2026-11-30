import r2Service from '../service/r2-service';
import app from '../hono/hono';
import { publicObjectKey } from '../utils/public-object-key';

app.get('/oss/*', async (c) => {
	const key = publicObjectKey(c.req.path.split('/oss/')[1]);
	if (!key) return c.notFound();
	const resp = await r2Service.toObjResp(c, key);
	if (!resp) {
		return c.notFound();
	}
	return resp;
});


