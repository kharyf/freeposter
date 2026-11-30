// Platforms send the browser here after an account is connected (they need an https address); this forwards
// the platform's response, unchanged, to the FreePoster app running on this same computer. Loaded in <head>, so
// a returning sign-in moves on before the homepage draws; anyone else simply sees the homepage.
//
// FreePoster starts every connection with state = "<port>.<random>", so the port says where the app listens.
// The only place this page ever sends anyone is http://localhost:<port>/callback. The authorization code it
// passes along is useless without the app's secret and PKCE verifier, which never leave that computer.
(function () {
  var params = new URLSearchParams(location.search || location.hash.slice(1));
  var match = /^(\d{1,5})\./.exec(params.get("state") || "");
  var port = match ? Number(match[1]) : 0;

  if (port >= 1 && port <= 65535) {
    location.replace("http://localhost:" + port + "/callback?" + params.toString());
    return;
  }
  // A sign-in response that didn't come from FreePoster: say so above the homepage.
  if (params.has("code") || params.has("error") || params.has("state")) {
    document.addEventListener("DOMContentLoaded", function () {
      document.getElementById("noticeText").textContent =
        "This sign-in link didn't come from FreePoster. To connect an account, start again from the Connect button in the FreePoster app.";
      document.getElementById("notice").className = "notice show";
    });
  }
})();
