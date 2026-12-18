# lightapi

Lightweight backend dev toolkit. Scan your Express or Fastify app, generate OpenAPI docs, and spin up a fake API, with no annotations needed.

## Install

```
npm install -D @rajarajan7117/lightapi
```

Or run without installing:

```
npx @rajarajan7117/lightapi routes .
```

## Usage

### `lightapi routes [dir]`

Lists every route with its method, path, auth status and middleware.

```
lightapi routes .
lightapi routes . --json
lightapi routes . --html
lightapi routes . --verbose
```

Example output:

```
METHOD  PATH    AUTH         MIDDLEWARE  LOCATION
GET     /       UNPROTECTED  -           index.js:6
GET     /users  protected    auth        index.js:7
POST    /users  UNPROTECTED  -           index.js:8

3 routes, 2 unprotected, 0 unresolved
```

### `lightapi docs [dir]`

Generates an OpenAPI 3.0 spec from your routes: paths, `{id}` params, request bodies from `req.body`, response shapes from `res.json(...)`, and `bearerAuth` on protected routes.

```
lightapi docs .
lightapi docs . --yaml
lightapi docs . --out openapi.json
```

### `lightapi mock [openapi.json] --port 4000`

Starts a fake API server using realistic data from `@faker-js/faker`. If no file is given, it scans the current folder and generates the spec first.

```
lightapi mock . --port 4000
lightapi mock openapi.json --delay 500
lightapi mock . --error-rate 0.3
```

Example:

```
curl localhost:4000/users
[{"id":597613,"name":"Silas Kovacek","email":"Hollis_Watsica@yahoo.com"}]
```

## What lightapi refuses to do

lightapi never guesses. Anything it cannot determine exactly is reported as unresolved instead of being made up:

- Non-static route paths, such as `app.get(SOME_VARIABLE, ...)`
- Imports it cannot resolve
- Routers that are never mounted
- Response shapes that come from database calls, since the data shape is not visible in the code
- Middleware order across files

## License

MIT
