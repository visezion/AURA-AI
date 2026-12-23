"""The dependency-free tracking script served at ``GET /api/v1/public/aura.js``.

No cookies, no storage, no fingerprinting. It does nothing when Do Not Track or Global Privacy
Control is set (the server independently drops such requests too). Body is sent as text/plain so
the browser needs no CORS preflight.
"""

TRACKING_SCRIPT = (
    '(function(w,d,n,l){var s=d.currentScript,k=s&&s.getAttribute("data-site");'
    'if(!k||n.doNotTrack=="1"||w.doNotTrack=="1"||n.msDoNotTrack=="1"||n.globalPrivacyControl)'
    "return;"
    'var u=s.src.replace(/aura\\.js.*/,"collect"),r=d.referrer,p="",h=w.history,o=h.pushState;'
    "function t(e,m,x){var b={site_key:k,type:e,url:l.href,referrer:r};"
    "if(m)b.name=m;if(x)b.props=x;b=JSON.stringify(b);"
    'n.sendBeacon?n.sendBeacon(u,new Blob([b],{type:"text/plain"})):'
    'fetch(u,{method:"POST",body:b,keepalive:!0,mode:"no-cors"})}'
    'function v(){if(p!=l.href){t("pageview");r=p=l.href}}'
    "h.pushState=function(){o.apply(h,arguments);v()};"
    'w.addEventListener("popstate",v);'
    'w.aura=function(m,x){t("event",m,x)};v()})(window,document,navigator,location);\n'
)


def snippet(base_url: str, site_key: str) -> str:
    """The HTML tag a site owner pastes into their pages."""
    root = base_url.rstrip("/")
    return f'<script defer data-site="{site_key}" src="{root}/api/v1/public/aura.js"></script>'
