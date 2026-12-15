// The console distribution's viewer-request function (infra/console.tf), as Propaganda's is. Terraform renders this
// file: the console host (var.console_host) is put where CONSOLE_HOST is set below, the one
// placeholder. Keep the file free of any other dollar-brace or percent-brace: templatefile()
// would read it as its own.
//
// The distribution answers on two names: the console host, where a person opens Shipyard, and
// the service host, the address everything that is not a person was given: every fleet member
// enrolled before 2026-12 (its fleet.json), and the GitHub App's webhook (infra/main.tf). This
// function runs on the static origin only (the default behavior). The API behaviors (/api/*,
// /fleet/*, /enroll*, /hooks/*, /healthz) never see it, so a heartbeat, an enrollment or a webhook
// is answered on whichever name it came to, and is never redirected.
//
//   a page (a path with no file extension) on any name but the console host
//       301 to the same path and query on the console host: the console has one address
//   a page on the console host
//       the single-page app (index.html), which routes it
//   a file (a path with an extension), on either name
//       itself
var CONSOLE_HOST = '${console_host}';

// The query string as it came (CloudFront hands it over parsed; the values are still encoded).
function queryOf(querystring) {
  var parts = [];
  for (var key in querystring) {
    var entry = querystring[key];
    var values = entry.multiValue ? entry.multiValue : [entry];
    for (var i = 0; i < values.length; i++) {
      parts.push(values[i].value === '' ? key : key + '=' + values[i].value);
    }
  }
  return parts.length ? '?' + parts.join('&') : '';
}

function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var page = uri === '/' || uri.indexOf('.') === -1;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : '';
  if (page && host !== CONSOLE_HOST) {
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      // An hour, not forever: a browser asks again, so the address can be changed again.
      headers: {
        location: { value: 'https://' + CONSOLE_HOST + uri + queryOf(request.querystring) },
        'cache-control': { value: 'max-age=3600' },
      },
    };
  }
  if (uri === '/' || !page) { return request; }
  request.uri = '/index.html';
  return request;
}
