/**
 * "What's New" content, bound to the EXACT build it describes.
 *
 * STRICT RULE (see root AGENTS.md §15): a note is not evergreen documentation.
 * Every release block carries the `buildId` of the commit whose diff was read
 * to write it. The modal asks for notes by the staged marker's build id; if
 * there is no exact match it shows an explicit "no verified notes" state —
 * it never falls back to an older build's prose. A feature change that makes
 * an old note wrong must edit or delete that note in the SAME commit.
 *
 * Keep entries in Hinglish, specific, and always carry a real reason.
 */

export interface WhatsNewItem {
  title: string;
  detail: string;
  reason: string;
}

export interface WhatsNewRelease {
  /** The exact staged build id these notes were verified against. */
  buildId: string;
  headline: string;
  items: WhatsNewItem[];
}

export const WHATS_NEW_RELEASES: WhatsNewRelease[] = [
  {
    buildId: 'ci-eb54a2a',
    headline: "What's New ab asli build ke hisaab se chalti hai",
    items: [
      {
        title: 'Notes ab jo build chal raha hai uske hain, staged marker ke nahi',
        detail:
          'Sheet marker ka buildId padh rahi thi. Update staged hota to purani app ke upar naye build ke notes dikhte the. Ab lookup runningBuildId se hota hai, aur staged hone par ek banner batata hai ki naya build disk par hai.',
        reason:
          'Jo code screen par chal raha hai wahi describe hona chahiye - staged binary ka note padhna aisa document dikhana tha jo abhi install hi nahi hua.'
      },
      {
        title: 'Normal install par bhi notes khulti hain',
        detail:
          'Auto-open sirf updateReady par hota tha, yaani sirf jab app chal rahi ho aur naya build stage ho. App band karke deploy karne par (sabse common raasta) modal kabhi nahi khulta tha. Ab har naye running build par ek baar khulta hai, localStorage me build id yaad rakhta hai.',
        reason:
          'Update aata tha, docs kabhi dikhte hi nahi the - kyunki unhe kholne wala trigger hi sirf staged path par tha.'
      },
      {
        title: 'Unknown build par "koi note nahi" ab sach me dikhta hai',
        detail:
          'whatsNewFor() unknown build par bhi truthy placeholder deta tha, isliye {#if release} hamesha sach tha aur empty state dead thi. Ab release null hota hai aur placeholder notes ki tarah render nahi hota.',
        reason:
          'Jhootha "verified" block dikhane se behtar hai saaf batana ki is build ka note nahi hai.'
      },
      {
        title: 'Pichla update + exactly 3 purane docs',
        detail:
          'Sheet me ab teen hisse hain: is build ke notes, pichle update me kya aaya (alag label ke saath), aur history me exactly 3 purane builds. Current build history se filter hota hai.',
        reason:
          'Log purane notes dobara padhna chahte the, par unbounded list aur current build ka duplicate history ko bekaar bana rahe the.'
      }
    ]
  },
  {
    buildId: 'ci-a6a8613',
    headline: 'Alt+K har overlay ke upar + update notes ka darwaza',
    items: [
      {
        title: 'Alt+K ab profile menu khula hone par bhi chalta hai',
        detail:
          'Chord overlay guards ke baad tha, isliye avatar menu ya shortcut sheet khula ho to handler wahin return kar jata tha. Ab Alt+K sab guards se pehle chalta hai: khula menu band hota hai aur palette usi press me khulti hai.',
        reason:
          'User notes dhoondhne ke liye menu kholta tha aur wahin Alt+K dabata tha - exactly usi state me chord mar raha tha. Global chord ko overlay ke neeche dabna nahi chahiye.'
      },
      {
        title: 'Profile menu se "Update notes" khulta hai',
        detail:
          "Avatar menu me naya row hai (history badge ke saath) jo What's New sheet kholta hai. Sheet me is build ke notes, pichle update ke notes aur purane builds ki history hai.",
        reason:
          'History archive code me thi par use kholne ka koi button nahi tha - aisa feature user ke liye exist hi nahi karta.'
      }
    ]
  },
  {
    buildId: 'ci-48014b1',
    headline: 'Page ke andar Alt+K, Ctrl+W ka focus, F11 race',
    items: [
      {
        title: 'Alt+K ab page ke andar bhi kaam karta hai',
        detail:
          'Focused page ek alag native webview hai, isliye uske keys sirf browser_shim.js ki table se aate hain. Us table me alt+k row add hui aur browser map me openPalette binding - ab page, address bar, Home aur Studio sab jagah same chord hai.',
        reason:
          'Shim table me row hi nahi thi, isliye page par focus hone par Alt+K app tak pahunchta hi nahi tha.'
      },
      {
        title: 'Ctrl+W sirf ek baar nahi - har baar',
        detail:
          'Tab band hone par OS focus destroyed child HWND par baitha rehta tha. Ab closeTab aur har tab-switch ke baad browser_focus_shell chalta hai, to agla chord shell sunta hai. window.focus() native child par no-op tha, isliye purana fix kaam nahi kiya.',
        reason:
          'Pehla close chalta tha, uske baad har key dead child window par jaati thi - Windows ka default beep sunai deta tha.'
      },
      {
        title: 'F11 double-toggle race band',
        detail:
          'Ek hi press do doors se report ho sakta hai (page shim + shell handler). Dono purana isFullscreen() padh kar toggle karte the, isliye window ya to stuck ho jati thi ya press no-op lagta tha. Ab transition serialized hai.',
        reason:
          'Do awaited toggles ek hi state padh rahe the - classic race jisme fullscreen on/off ek saath chalti thi.'
      },
      {
        title: "What's New me purane builds ki history",
        detail:
          'Sheet ke neeche history section hai jisme purane builds ke notes labelled history me dikhte hain. Ye section whatsNewFor me kabhi feed nahi hota, isliye purana note current build ka note ban kar nahi dikh sakta.',
        reason:
          'Log purane update notes dobara padhna chahte the, par unhe current build ke notes ke saath mix karna AGENTS 15 ka rule todta hai.'
      }
    ]
  },
  {
    buildId: 'ci-0fb971a',
    headline: 'Chhe UI bugs: address bar, shortcuts, toast, palette, RAM chip',
    items: [
      {
        title: 'Naya tab: about:blank nahi, asli placeholder',
        detail:
          'Blank tab ka URL seedha placeholder me ja raha tha. Ab blank tab par "Search ya address likho..." dikhta hai.',
        reason:
          'Address bar me about:blank dikhna browser ki galti jaisa lagta tha, URL likhne ki jagah ka pata hi nahi chalta tha.'
      },
      {
        title: 'Shortcut sheet: Alt+K palette, Ctrl+K address bar',
        detail:
          'Sheet Ctrl+K ko palette batati thi jabki browser me wo address bar focus karta hai. Ab sheet Alt+K palette aur Ctrl+K search/address bar sikhata hai; purane comments bhi saath theek hue.',
        reason:
          'Sheet ek aisi key sikha rahi thi jo dusra kaam karti thi - user ko lagna tha shortcut toota hua hai.'
      },
      {
        title: 'Toast par mouse rukao to gayab nahi hota',
        detail:
          'Toast container pointer-events-none tha aur pill ne auto par opt-in nahi kiya tha, isliye hover kabhi fire nahi hota tha. Ab pill hover par drain freeze karti hai; lamba text max-width + wrap se screen ke andar rehta hai.',
        reason:
          'Lamba error padhne ke liye mouse le jao to toast gayab - hover-hold code tha hi nahi, sirf comment tha.'
      },
      {
        title: 'Palette ka Downloads command browser kholta hai',
        detail:
          'Command sirf downloads.open = true karta tha, par DownloadsPanel sirf BrowserView ke andar mount hota hai. Ab pehle browser khulta hai, phir panel - per-download rows bhi same.',
        reason:
          'Browser ke bahar se command chalane par kuch bhi nahi hota tha, kyunki panel mount hi nahi hota tha.'
      },
      {
        title: 'Palette ka focus trap asli hua',
        detail:
          'Tab ab dialog ke andar cycle karta hai (focus-trap.ts, 6 tests), backdrop par wheel page scroll nahi karta, Escape kahin se band karta hai aur focus wapas trigger par jata hai.',
        reason:
          'Header "real focus trap" likha tha par code me Tab background cards par chala jata tha - keyboard user ke liye modal khula hone ka matlab hi nahi tha.'
      },
      {
        title: 'Preview ka RAM chip jhooth nahi bolta',
        detail:
          'Browser preview system RAM padh nahi sakta, isliye chip ab JS heap aur uska apna limit dikhata hai aur "JS" label karta hai. Desktop app me pehle jaisa asli RAM hi rehta hai.',
        reason:
          '27 MB / 8 GB jaise numbers system RAM nahi the - wo JS heap tha, aur galat label se app ka memory profile galat padha ja raha tha.'
      }
    ]
  },
  {
    buildId: 'ci-2f9a062',
    headline: "What's New overlap fix + build identity",
    items: [
      {
        title: "What's New modal ab browser page ke upar dikhega",
        detail:
          "Modal khulne par native browser webview 1x1 park hota hai (jaise tools/settings/help), band hone par wapas restore. Ab What's New page ke peeche nahi chhupta.",
        reason:
          'Child WebView2 hamesha main HTML ke upar paint karta tha, isliye DOM overlay jhup jata tha jab browser khula ho.'
      },
      {
        title: 'Modal ab asli build identity dikhat hai',
        detail:
          'Har open par marker se staged buildId, running buildId, build time aur version padha jata hai. Koi evergreen/purana note ab nahi dikhta — unknown build par neutral state aata hai.',
        reason:
          'Hand-written list har build par wahi purani baatein dikhata tha (jaise YouTube default pin), jo change ke baad galat ho chuka tha. Ab notes exact build se jude hain.'
      }
    ]
  },
  {
    buildId: 'ci-0ed26d6',
    headline: 'Command palette + browser keys + media card',
    items: [
      {
        title: 'Command palette: typing actually works now',
        detail:
          'Palate ka onKey handler define tha lekin input se juda hi nahi tha — isliye type karne par Enter, ↑↓ aur Escape kuch nahi karte the. Ab input par onkeydown wired hai: type karo, arrow se move karo, Enter se chalao, Esc se band karo. Ek hi jagah se open tabs, recent projects, browsing history aur downloads milte hain.',
        reason:
          'Focus trap sirf comment me tha, code me nahi. Notes ke liye alag-alag jagah dhoondna padta tha; ab ek search sab data ko cover karta hai.'
      },
      {
        title: 'Ctrl+K Firefox ka search, Alt+K universal palette',
        detail:
          'Browser me Ctrl+K ab Firefox ki tarah address bar / search par focus karta hai. Command palette Alt+K se khulti hai — Home, Studio aur Browser, kahi bhi.dono keys ka matlab ab har screen par same hai.',
        reason:
          'Pehle Ctrl+K palette tha aur Alt+K browser search — same key alag screen par alag kaam karti thi. Firefox wali key Firefox jaisi rakhkar doosri ko universal kiya gaya.'
      },
      {
        title: 'Media flyout: pin X ke left, detail ke liye > right',
        detail:
          'Pin icon ab X ke left me hai aur X ke right me naya > chevron hai. Chevron dabaate hi card expand hoke batata hai ki audio kis tab se aa raha hai, aur “Keep open” se card 5 second baad hide nahi hota.',
        reason:
          'Multi-tab me audio chalne par notification jaldi chhup jati thi aur kis tab se aa raha hai ye pata nahi chalta tha. Chevron se wo detail aur keep-open dono mil gaye.'
      }
    ]
  },
  {
    buildId: 'ci-fa8b922',
    headline: 'Batch transcript studio-only + browser memory',
    items: [
      {
        title: 'Batch transcript sirf studio me',
        detail:
          'Home dashboard par batch panel aur dono batch buttons hata diye gaye. Panel ab sirf editor (studio) branch me mount hota hai; entry point transcript header ke ≡ menu me hai — Batch transcript option ke saath.',
        reason:
          'Home screen par batch panel chal rahe transcription ka dikhava deta tha jahan se user kuch kar hi nahi sakta tha. Entry sirf us jagah rakhi gayi jahan kaam hota hai.'
      },
      {
        title: 'Ctrl+1 … Ctrl+9 pure app me',
        detail:
          'Koi bhi tab open ho to Ctrl+1 se Ctrl+9 Home, Studio ya Browser — kahi se bhi us tab par jump karte hain; Ctrl+9 last tab. Nayi tab khulne par us screen par browser view bhi open ho jata hai.',
        reason:
          'Tab switch sirf browser view me kaam karta tha, jabaki tab chips har header me dikhte hain. Chips dikhne ka matlab tha unhe kahi se bhi pakadna possible hona chahiye.'
      },
      {
        title: 'Pinned sites: last 3, exact URL, auto-pin',
        detail:
          'Last teen pinned sites exact URL ke saath SQLite me yaad rakhe jate hain. Site dobara kholne par auto-pin hoti hai — jab tak user ne pehle usse explicitly unpin na kiya ho. Unpin karne par wo decision tombstone ki tarah save hoti hai, limit 3 hai.',
        reason:
          'Har launch par same teen sites dobara pin karna padta tha. Unpin ke baad dobara pin na hone se user ka faisla respect hota hai.'
      },
      {
        title: 'Browsing history ab SQLite me',
        detail:
          'History entry me exact URL, title aur exact millisecond timestamp hota hai. Pehle ye sirf localStorage me tha; ab durable SQLite kv me bhi likha jata hai aur startup par merge hota hai.',
        reason:
          'Webview storage wipe hone par visit log chala jata tha — Ctrl+H panel khali dikhta tha. SQLite copy se time aur URL dono bache rehte hain.'
      }
    ]
  }
];

/**
 * The only safe lookup. An unknown build gets a neutral state, never an older
 * build's notes. `installedBuild()` supplies the staged id from the on-disk
 * marker, so a stale hand-written list can never masquerade as current.
 */
export function whatsNewFor(stagedBuildId: string | undefined): WhatsNewRelease {
  if (!stagedBuildId) return UNVERIFIED_RELEASE;
  const id = stagedBuildId.trim().toLowerCase();
  return WHATS_NEW_RELEASES.find((r) => r.buildId.toLowerCase() === id) ?? UNVERIFIED_RELEASE;
}

export const UNVERIFIED_RELEASE: WhatsNewRelease = {
  buildId: '',
  headline: 'Is build ke liye koi verified notes nahi',
  items: [
    {
      title: 'Notes is exact build se jude hote hain',
      detail:
        'Jo build stage hua hai uske liye kisi ne release notes verify nahi kiye. Purane build ki baatein yahan dikhana galat hota, isliye kuch nahi dikhaya ja raha. Commit diff dekhein ya agle build me notes add karne ka request karein.',
      reason:
        'What’s New me purani/galat jaankari dikhne se user nayi build ke baare me galat faisla le sakta tha. Strict rule: sirf exact match dikhao.'
    }
  ]
};

/** Kept for callers that only want the newest verified notes. */
export const WHATS_NEW = WHATS_NEW_RELEASES[0];
