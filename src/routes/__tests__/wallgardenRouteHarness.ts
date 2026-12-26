export interface RouteLayer {
  route?: {
    path?: string;
    methods: Record<string, boolean>;
    stack: Array<{ handle: (req: unknown, res: unknown, next: unknown) => Promise<unknown> }>;
  };
}

export interface FakeRes {
  statusCode: number;
  body: unknown;
  status(code: number): FakeRes;
  json(payload: unknown): void;
}

export function handlerFor(target: unknown, method: string, path: string) {
  const layers = (target as unknown as { stack: RouteLayer[] }).stack;
  const layer = layers.find(entry => entry.route?.path === path && entry.route.methods[method]);
  if (!layer?.route) throw new Error(`${method} ${path} is not registered`);
  return layer.route.stack.at(-1)!.handle;
}

export function fakeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
    },
  };
  return res;
}

export async function invokeWallgardenPost(target: unknown, path: string, body: unknown) {
  const res = fakeRes();
  const errors: unknown[] = [];
  await handlerFor(target, "post", path)({ body, params: {}, query: {} }, res, (e: unknown) =>
    errors.push(e),
  );
  return { res, errors };
}
