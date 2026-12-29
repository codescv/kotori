import Foundation

/// The bundled core starter dictionary (common vocabulary with pitch accent + kanji), installed
/// on first launch so lookup works offline before any Yomitan/JMdict import.
///
/// Rows are compact TSV to keep the Swift type-checker fast:
/// `expression \t reading \t pos \t pitch-positions \t glosses(;) \t frequency-rank`.
public enum StarterDictionary {
  public static let title = "Kotori Starter (JMdict core)"
  public static let revision = "2026.11"

  static let terms = """
    食べる\tたべる\tv1 vt\t2\tto eat\t120
    飲む\tのむ\tv5m vt\t1\tto drink;to swallow\t310
    読む\tよむ\tv5m vt\t1\tto read\t260
    書く\tかく\tv5k vt\t1\tto write;to draw\t240
    見る\tみる\tv1 vt\t1\tto see;to look;to watch\t60
    行く\tいく\tv5k-s vi\t0\tto go;to move toward\t40
    来る\tくる\tvk vi\t1\tto come;to arrive\t70
    する\tする\tvs-i\t0\tto do;to make\t10
    話す\tはなす\tv5s vt\t2\tto speak;to talk\t330
    聞く\tきく\tv5k vt\t0\tto hear;to listen;to ask\t200
    言う\tいう\tv5u vt\t0\tto say;to call\t30
    思う\tおもう\tv5u vt\t2\tto think;to feel\t50
    分かる\tわかる\tv5r vi\t2\tto understand;to know\t90
    知る\tしる\tv5r vt\t0\tto know;to learn of\t110
    待つ\tまつ\tv5t vt\t1\tto wait\t280
    死ぬ\tしぬ\tv5n vi\t0\tto die\t420
    遊ぶ\tあそぶ\tv5b vi\t0\tto play;to enjoy oneself\t520
    泳ぐ\tおよぐ\tv5g vi\t2\tto swim\t1800
    飛ぶ\tとぶ\tv5b vi\t0\tto fly;to jump\t900
    会う\tあう\tv5u vi\t1\tto meet\t230
    買う\tかう\tv5u vt\t0\tto buy\t380
    作る\tつくる\tv5r vt\t2\tto make;to create\t250
    使う\tつかう\tv5u vt\t0\tto use\t180
    持つ\tもつ\tv5t vt\t1\tto hold;to have\t160
    入る\tはいる\tv5r vi\t1\tto enter;to go in\t150
    出る\tでる\tv1 vi\t1\tto leave;to appear\t130
    帰る\tかえる\tv5r vi\t1\tto return home;to go back\t350
    走る\tはしる\tv5r vi\t2\tto run\t700
    起きる\tおきる\tv1 vi\t2\tto get up;to wake up;to happen\t400
    寝る\tねる\tv1 vi\t0\tto sleep;to go to bed\t600
    始まる\tはじまる\tv5r vi\t0\tto begin;to start\t450
    終わる\tおわる\tv5r vi\t0\tto end;to finish\t430
    忘れる\tわすれる\tv1 vt\t0\tto forget\t480
    覚える\tおぼえる\tv1 vt\t3\tto remember;to memorize\t650
    教える\tおしえる\tv1 vt\t0\tto teach;to tell\t500
    生きる\tいきる\tv1 vi\t2\tto live;to exist\t390
    助ける\tたすける\tv1 vt\t3\tto save;to rescue;to help\t620
    信じる\tしんじる\tv1 vt\t3\tto believe;to trust\t680
    戦う\tたたかう\tv5u vi\t0\tto fight;to battle\t750
    守る\tまもる\tv5r vt\t2\tto protect;to keep (a promise)\t560
    頑張る\tがんばる\tv5r vi\t3\tto persevere;to do one's best\t610
    勉強\tべんきょう\tn vs\t0\tstudy;studying\t540
    日本語\tにほんご\tn\t0\tJapanese (language)\t800
    私\tわたし\tpn\t0\tI;me\t20
    猫\tねこ\tn\t1\tcat\t950
    犬\tいぬ\tn\t2\tdog\t1100
    箸\tはし\tn\t1\tchopsticks\t4800
    橋\tはし\tn\t2\tbridge\t2300
    端\tはし\tn\t0\tend;edge;tip\t2600
    雨\tあめ\tn\t1\train\t1200
    飴\tあめ\tn\t0\tcandy;sweets\t5200
    花\tはな\tn\t2\tflower;blossom\t1000
    鼻\tはな\tn\t0\tnose\t3300
    学校\tがっこう\tn\t0\tschool\t580
    先生\tせんせい\tn\t3\tteacher;doctor;master\t340
    友達\tともだち\tn\t0\tfriend;companion\t470
    今日\tきょう\tn adv\t1\ttoday\t140
    明日\tあした\tn adv\t3\ttomorrow\t360
    昨日\tきのう\tn adv\t2\tyesterday\t440
    時間\tじかん\tn\t0\ttime;hours\t170
    大丈夫\tだいじょうぶ\tadj-na\t3\tall right;okay;safe\t320
    本当\tほんとう\tn adj-no\t0\ttruth;reality;really\t190
    好き\tすき\tadj-na\t2\tliked;favourite;to like\t210
    嫌い\tきらい\tadj-na\t0\thated;disliked\t900
    可愛い\tかわいい\tadj-i\t3\tcute;adorable\t520
    楽しい\tたのしい\tadj-i\t3\tfun;enjoyable\t470
    美味しい\tおいしい\tadj-i\t0,3\tdelicious;tasty\t880
    新しい\tあたらしい\tadj-i\t4\tnew;fresh\t410
    早い\tはやい\tadj-i\t2\tearly;fast;quick\t530
    高い\tたかい\tadj-i\t2\thigh;tall;expensive\t270
    安い\tやすい\tadj-i\t2\tcheap;inexpensive\t990
    大きい\tおおきい\tadj-i\t3\tbig;large\t290
    小さい\tちいさい\tadj-i\t3\tsmall;little\t370
    強い\tつよい\tadj-i\t2\tstrong;powerful\t460
    怖い\tこわい\tadj-i\t2\tscary;frightening\t720
    寒い\tさむい\tadj-i\t2\tcold (weather)\t1300
    暑い\tあつい\tadj-i\t2\thot (weather)\t1400
    優しい\tやさしい\tadj-i\t0,3\tkind;gentle\t690
    いい\tいい\tadj-ix\t1\tgood;fine;nice\t25
    世界\tせかい\tn\t1\tthe world;society\t300
    心\tこころ\tn\t2,3\tmind;heart;spirit\t260
    空\tそら\tn\t1\tsky;the heavens\t740
    夢\tゆめ\tn\t2\tdream\t510
    魔法\tまほう\tn\t0\tmagic;witchcraft\t1600
    取り扱い\tとりあつかい\tn\t0\ttreatment;handling\t2900
    食べ物\tたべもの\tn\t3,2\tfood\t1250
    一緒\tいっしょ\tn adv\t0\ttogether;at the same time\t230
    本\tほん\tn\t1\tbook;volume\t390
    人\tひと\tn\t0\tperson;human\t35
    子供\tこども\tn\t0\tchild;children\t420
    女の子\tおんなのこ\tn\t3\tgirl\t640
    男\tおとこ\tn\t3\tman;male\t280
    女\tおんな\tn\t3\twoman;female\t300
    何\tなに\tpn\t1\twhat\t45
    誰\tだれ\tpn\t1\twho\t220
    名前\tなまえ\tn\t0\tname\t330
    家\tいえ\tn\t2\thouse;home;family\t310
    水\tみず\tn\t0\twater\t560
    電車\tでんしゃ\tn\t0,1\ttrain;electric train\t1500
    映画\tえいが\tn\t0,1\tmovie;film\t1050
    音楽\tおんがく\tn\t1\tmusic\t1350
    ありがとう\tありがとう\tint\t2\tthank you\t80
    すみません\tすみません\texp int\t4\texcuse me;I'm sorry\t260
    よろしく\tよろしく\tadv int\t0\tplease treat me well;best regards\t450
    やはり\tやはり\tadv\t2\tas expected;after all\t350
    とても\tとても\tadv\t0\tvery;awfully\t250
    は\tは\tprt\t0\ttopic marker particle\t1
    が\tが\tprt\t0\tsubject marker particle;but\t2
    を\tを\tprt\t0\tdirect object marker particle\t3
    に\tに\tprt\t0\tat;in;to (target/time particle)\t4
    で\tで\tprt\t0\tat;by;with (location/means particle)\t5
    と\tと\tprt\t0\tand;with;if/when (quotative particle)\t6
    も\tも\tprt\t0\talso;too;even\t7
    の\tの\tprt\t0\tpossessive particle;nominalizer\t8
    よ\tよ\tprt\t0\tsentence-final emphasis particle\t15
    ね\tね\tprt\t0\tsentence-final confirmation particle\t16
    か\tか\tprt\t0\tquestion particle;or\t9
    """

  static let kanji = """
    食\tショク ジキ\tく.う た.べる\teat;food\t9
    飲\tイン\tの.む\tdrink\t12
    読\tドク トク\tよ.む\tread\t14
    書\tショ\tか.く\twrite\t10
    見\tケン\tみ.る\tsee;look\t7
    行\tコウ ギョウ\tい.く おこな.う\tgo;conduct\t6
    来\tライ\tく.る\tcome\t7
    話\tワ\tはな.す はなし\ttalk;story\t13
    聞\tブン モン\tき.く\thear;ask;listen\t14
    言\tゲン ゴン\tい.う こと\tsay;word\t7
    思\tシ\tおも.う\tthink\t9
    分\tブン フン ブ\tわ.かる わ.ける\tpart;minute;understand\t4
    知\tチ\tし.る\tknow;wisdom\t8
    高\tコウ\tたか.い\ttall;high;expensive\t10
    日\tニチ ジツ\tひ か\tday;sun;Japan\t4
    本\tホン\tもと\tbook;origin;main\t5
    語\tゴ\tかた.る\tword;language\t14
    人\tジン ニン\tひと\tperson\t2
    学\tガク\tまな.ぶ\tstudy;learning\t8
    校\tコウ\t\tschool\t10
    先\tセン\tさき\tbefore;ahead;previous\t6
    生\tセイ ショウ\tい.きる う.まれる\tlife;birth\t5
    私\tシ\tわたし\tI;private\t7
    猫\tビョウ\tねこ\tcat\t11
    犬\tケン\tいぬ\tdog\t4
    雨\tウ\tあめ\train\t8
    花\tカ\tはな\tflower\t7
    今\tコン キン\tいま\tnow\t4
    明\tメイ ミョウ\tあか.るい あ.ける\tbright;light\t8
    時\tジ\tとき\ttime;hour\t10
    間\tカン ケン\tあいだ ま\tinterval;space\t12
    大\tダイ タイ\tおお.きい\tlarge;big\t3
    小\tショウ\tちい.さい こ\tlittle;small\t3
    心\tシン\tこころ\theart;mind\t4
    空\tクウ\tそら あ.く\tsky;empty\t8
    夢\tム\tゆめ\tdream\t13
    魔\tマ\t\twitch;demon\t21
    法\tホウ\t\tmethod;law\t8
    強\tキョウ ゴウ\tつよ.い\tstrong\t11
    子\tシ ス\tこ\tchild\t3
    女\tジョ ニョ\tおんな め\twoman;female\t3
    男\tダン ナン\tおとこ\tmale;man\t7
    世\tセイ セ\tよ\tgeneration;world\t5
    界\tカイ\t\tworld;boundary\t9
    好\tコウ\tす.く この.む\tfond;pleasing\t6
    楽\tガク ラク\tたの.しい\tmusic;comfort;fun\t13
    新\tシン\tあたら.しい\tnew\t13
    早\tソウ\tはや.い\tearly;fast\t6
    友\tユウ\tとも\tfriend\t4
    達\tタツ\t\taccomplished;plural\t12
    勉\tベン\tつと.める\texertion\t10
    強\tキョウ\tつよ.い\tstrong\t11
    水\tスイ\tみず\twater\t4
    名\tメイ ミョウ\tな\tname\t6
    前\tゼン\tまえ\tin front;before\t9
    家\tカ ケ\tいえ や\thouse;home\t10
    何\tカ\tなに なん\twhat\t7
    取\tシュ\tと.る\ttake;fetch\t8
    扱\tソウ\tあつか.う\thandle;treat\t6
    """

  /// Parsed starter term rows (expression, reading, pos, pitch positions, glosses, frequency).
  public static func termRows() -> [(String, String, String, [Int], [String], Int)] {
    return terms.split(separator: "\n").compactMap { line in
      let cols = line.trimmingCharacters(in: .whitespaces).components(separatedBy: "\t")
      guard cols.count >= 6 else { return nil }
      let pitches = cols[3].split(separator: ",").compactMap { Int($0) }
      let glosses = cols[4].components(separatedBy: ";")
      return (cols[0], cols[1], cols[2], pitches, glosses, Int(cols[5]) ?? 0)
    }
  }

  public static func kanjiRows() -> [KanjiEntry] {
    var seen: Set<String> = []
    return kanji.split(separator: "\n").compactMap { line in
      let cols = line.trimmingCharacters(in: .whitespaces).components(separatedBy: "\t")
      guard cols.count >= 5, !seen.contains(cols[0]) else { return nil }
      seen.insert(cols[0])
      return KanjiEntry(
        character: cols[0], onyomi: cols[1].split(separator: " ").map(String.init),
        kunyomi: cols[2].split(separator: " ").map(String.init),
        meanings: cols[3].components(separatedBy: ";"), strokeCount: Int(cols[4]))
    }
  }

  public static func install(into store: DictionaryStore) throws {
    try store.importDictionary(title: title, revision: revision) { w in
      for (i, row) in termRows().enumerated() {
        let (expr, reading, pos, pitches, glosses, freq) = row
        try w.addTerm(
          expression: expr, reading: reading, pos: pos, glosses: glosses, score: 0, sequence: i + 1)
        try w.addPitch(expression: expr, reading: reading, positions: pitches)
        if freq > 0 { try w.addFrequency(expression: expr, reading: reading, value: freq) }
      }
      for k in kanjiRows() { try w.addKanji(k) }
    }
  }
}
