"""Hybrid rule-based and ML expense auto-categorizer with user feedback learning."""

from __future__ import annotations

import re
from collections import defaultdict
from functools import lru_cache
from typing import Any

from rapidfuzz import fuzz
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.models import CategorizerFeedback, Category

# ---------------------------------------------------------------------------
# Default Category Taxonomy
# ---------------------------------------------------------------------------

DEFAULT_CATEGORY_NAMES: tuple[str, ...] = (
    "Groceries",
    "Dining & Food",
    "Shopping",
    "Travel & Fuel",
    "Bills & Utilities",
    "Healthcare",
    "Entertainment",
    "Office & Education",
    "Other",
)
_DEFAULT_CATEGORY_NAMES_LOWER: frozenset[str] = frozenset(
    name.lower() for name in DEFAULT_CATEGORY_NAMES
)

_UNKNOWN_MERCHANTS: frozenset[str] = frozenset(
    {
        "",
        "unknown",
        "unknown merchant",
        "merchant",
        "na",
        "n a",
        "none",
        "null",
        "unnamed",
        "vendor",
        "cash",
    }
)

_LEGAL_SUFFIX_TOKENS: frozenset[str] = frozenset(
    {
        "pvt",
        "private",
        "ltd",
        "limited",
        "llp",
        "inc",
        "llc",
        "corp",
        "corporation",
        "plc",
        "gmbh",
        "co",
    }
)

_CUSTOM_STOPWORDS: frozenset[str] = frozenset(
    {
        "and",
        "or",
        "the",
        "for",
        "of",
        "in",
        "on",
        "to",
        "at",
        "by",
        "a",
        "an",
        "with",
        "my",
        "misc",
        "miscellaneous",
        "other",
        "general",
        "home",
        "work",
        "personal",
        "daily",
        "monthly",
        "weekly",
        "annual",
        "expense",
        "expenses",
        "bill",
        "bills",
        "service",
        "services",
        "item",
        "items",
        "fee",
        "fees",
        "charge",
        "charges",
        "store",
        "shop",
        "online",
        "payment",
        "payments",
        "care",
        "supplies",
        "stuff",
        "things",
        "goods",
        "products",
        "mart",
        "pay",
        "card",
        "bank",
        "order",
        "invoice",
        "receipt",
        "tax",
        "gst",
        "total",
        "price",
        "discount",
        "delivery",
        "india",
    }
)

_CUSTOM_SYNONYMS: dict[str, tuple[str, ...]] = {
    "pet": ("pets", "dog", "cat", "puppy", "kitten", "vet", "veterinary", "kibble", "kennel", "aquarium"),
    "pets": ("pet", "dog", "cat", "puppy", "kitten", "vet", "veterinary", "kibble", "kennel", "aquarium"),
    "gym": ("fitness", "workout", "yoga", "pilates", "crossfit", "barbell", "dumbbell", "cultfit", "cult fit"),
    "fitness": ("gym", "workout", "yoga", "pilates", "crossfit", "barbell", "dumbbell", "cultfit", "cult fit"),
    "gift": ("gifts", "present", "hamper", "bouquet", "florist"),
    "gifts": ("gift", "present", "hamper", "bouquet", "florist"),
    "charity": ("donation", "donations", "donate", "ngo", "relief"),
    "donation": ("donations", "donate", "charity", "ngo", "relief"),
    "donations": ("donation", "donate", "charity", "ngo", "relief"),
    "rent": ("lease", "landlord", "tenancy", "housing"),
    "housing": ("rent", "lease", "landlord", "tenancy"),
    "salon": ("haircut", "spa", "manicure", "pedicure", "parlour", "parlor", "barber", "grooming"),
    "grooming": ("salon", "haircut", "spa", "manicure", "pedicure", "parlour", "parlor", "barber"),
    "insurance": ("policy", "premium", "lic"),
    "childcare": ("daycare", "diaper", "diapers", "stroller", "nanny", "infant"),
    "baby": ("diaper", "diapers", "stroller", "infant", "childcare"),
    "software": ("saas", "subscription", "license", "licence", "hosting", "kubernetes", "docker"),
    "cloud": ("aws", "gcp", "azure", "kubernetes", "docker", "hosting", "server"),
    "coffee": ("espresso", "latte", "cappuccino", "americano", "mocha", "roaster", "roasters", "cafe"),
    "book": ("books", "bookstore", "novel", "paperback", "hardcover", "textbook"),
    "books": ("book", "bookstore", "novel", "paperback", "hardcover", "textbook"),
    "fuel": ("petrol", "diesel", "cng"),
}

# ---------------------------------------------------------------------------
# Seed Rule Dictionaries
# ---------------------------------------------------------------------------

# Checked first (most specific / compound brands before shorter brand prefixes).
COMPOUND_MERCHANT_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("Groceries", (
        "swiggy instamart", "instamart", "amazon fresh", "amazon pantry",
        "reliance fresh", "reliance smart", "smart bazaar", "jiomart", "jio mart",
        "more supermarket", "more megastore", "more hypermarket", "more retail",
        "natures basket", "nature's basket", "star bazaar", "metro cash and carry",
        "metro wholesale", "walmart grocery", "dmart ready", "d mart ready",
    )),
    ("Entertainment", (
        "amazon prime video", "prime video", "paytm insider", "district by zomato",
        "jiocinema", "jio cinema", "jiohotstar", "jio hotstar", "jiosaavn",
        "apple music", "apple tv", "pvr inox", "pvr cinemas", "carnival cinemas",
        "miraj cinemas", "amc theatres", "regal cinemas", "hbo max", "youtube premium",
    )),
    ("Dining & Food", (
        "uber eats", "ubereats", "blue tokai", "third wave coffee", "cafe coffee day",
        "tata starbucks", "costa coffee", "pizza hut", "burger king", "taco bell",
        "saravana bhavan", "barbeque nation", "wow momo", "oven story", "chai point",
        "krispy kreme", "bikanervala", "haldirams", "haldiram's",
    )),
    ("Office & Education", (
        "amazon web services", "aws cloud", "google workspace", "microsoft 365",
        "adobe creative", "crossword bookstores", "sapna book house", "landmark bookstore",
        "office depot", "officemax", "fedex office", "khan academy", "physics wallah",
        "mcgraw hill", "o'reilly", "oreilly", "zoom video", "zoom communications",
    )),
    ("Healthcare", (
        "apollo pharmacy", "apollo hospital", "apollo hospitals", "apollo clinic",
        "apollo diagnostics", "apollo 24/7", "apollo 24 7", "tata 1mg", "1mg",
        "dr lal pathlabs", "lal pathlabs", "max healthcare", "max hospital",
        "manipal hospital", "narayana health", "fortis hospital", "fortis healthcare",
        "srl diagnostics", "wellness forever", "guardian pharmacy", "boots pharmacy",
    )),
    ("Bills & Utilities", (
        "tata power", "tata play", "tata sky", "jiofiber", "jio fiber", "reliance jio",
        "myjio", "jio postpaid", "jio prepaid", "bharti airtel", "airtel xstream",
        "airtel fiber", "airtel postpaid", "adani electricity", "torrent power",
        "delhi jal board", "mahanagar gas", "indraprastha gas", "adani gas",
        "gujarat gas", "hp gas", "bharatgas", "bharat gas", "indane gas",
        "vi postpaid", "vi prepaid", "vodafone idea", "act fibernet", "you broadband",
        "dish tv", "sun direct", "con edison", "t-mobile", "t mobile", "at&t",
    )),
    ("Travel & Fuel", (
        "reliance petroleum", "jio bp", "hindustan petroleum", "indian oil",
        "bharat petroleum", "shell fuel", "shell station", "shell petrol",
        "shell v power", "shell v-power", "indigo airlines", "air india",
        "akasa air", "go first", "namma yatri", "metro rail", "delhi metro",
        "mumbai metro", "namma metro", "taj hotels", "fabhotels", "booking.com",
        "delta air", "united airlines", "british airways", "zoomcar",
    )),
    ("Shopping", (
        "reliance digital", "tata cliq", "tatacliq", "vijay sales", "vijaysales",
        "sangeetha mobiles", "apple store", "apple retail", "apple india",
        "shoppers stop", "max fashion", "marks & spencer", "marks and spencer",
        "urban ladder", "best buy", "h&m",
    )),
)

# Core single/short brand rules matched cleanly in merchant_name first, then text.
CORE_MERCHANT_RULES: dict[str, tuple[str, ...]] = {
    "Groceries": (
        "dmart", "d mart", "avenue supermarts", "bigbasket", "big basket",
        "blinkit", "grofers", "zepto", "spencers", "spencer's", "ratnadeep",
        "spar hypermarket", "easyday", "milkbasket", "milk basket",
        "country delight", "licious", "freshtohome", "whole foods", "trader joe",
        "trader joes", "aldi", "kroger", "costco", "tesco", "carrefour", "safeway",
    ),
    "Dining & Food": (
        "swiggy", "zomato", "starbucks", "ccd", "barista", "dunkin", "dominos",
        "domino's", "mcdonalds", "mcdonald's", "kfc", "subway", "haldiram",
        "mtr", "faasos", "behrouz", "eatfit", "eatsure", "chaayos",
        "chipotle", "panera", "doordash", "grubhub", "deliveroo",
    ),
    "Shopping": (
        "amazon", "flipkart", "croma", "myntra", "ajio", "nykaa", "meesho",
        "snapdeal", "poorvika", "ikea", "decathlon", "westside", "pantaloons",
        "zara", "uniqlo", "fabindia", "pepperfry", "lenskart", "titan",
        "ebay", "etsy", "asos", "shopify",
    ),
    "Travel & Fuel": (
        "uber", "ola", "rapido", "meru", "blusmart", "irctc", "indigo",
        "vistara", "spicejet", "makemytrip", "goibibo", "cleartrip", "yatra",
        "ixigo", "easemytrip", "redbus", "abhibus", "dmrc", "bmrc", "fastag",
        "hpcl", "iocl", "indianoil", "bpcl", "nayara", "essar", "chevron",
        "exxon", "exxonmobil", "totalenergies", "oyo", "treebo", "marriott",
        "hilton", "airbnb", "expedia", "lufthansa", "emirates", "lyft",
    ),
    "Bills & Utilities": (
        "bescom", "jio", "airtel", "mahavitaran", "msedcl", "tneb", "tangedco",
        "bses", "cesc", "uppcl", "dhbvn", "uhbvn", "bwssb", "igl", "indane",
        "bsnl", "hathway", "excitel", "tataplay", "d2h", "verizon", "comcast",
        "xfinity", "pg&e",
    ),
    "Healthcare": (
        "apollo", "medplus", "pharmeasy", "netmeds", "practo", "thyrocare",
        "metropolis", "fortis", "medanta", "aiims", "aster", "kims",
        "cloudnine", "cvs", "walgreens", "rite aid",
    ),
    "Entertainment": (
        "bookmyshow", "netflix", "pvr", "inox", "cinepolis", "spotify",
        "hotstar", "disney+", "sonyliv", "zee5", "audible", "kindle unlimited",
        "xbox", "playstation", "steam", "nintendo", "twitch", "imagicaa",
        "wonderla", "hulu",
    ),
    "Office & Education": (
        "udemy", "crossword", "staples", "coursera", "edx", "skillshare",
        "pluralsight", "unacademy", "byjus", "byju's", "vedantu", "upgrad",
        "simplilearn", "higginbothams", "scholastic", "pearson", "wework",
        "awfis", "innov8", "regus", "jetbrains", "github", "notion", "figma",
        "canva", "slack", "dropbox", "printo", "vistaprint",
    ),
    "Other": (
        "urban company", "urbanclap", "porter", "nobroker",
    ),
}

# Merchants that are safe to match directly inside raw_text/merchant without false positives;
# ambiguous short words (shell, target, ola, indigo, jio) have stricter rules in raw_text.
_STRICT_MERCHANT_ONLY_TOKENS: frozenset[str] = frozenset(
    {"shell", "ola", "indigo", "target", "titan", "aster", "steam", "notion", "slack"}
)

# High-precision domain keyword rules (checked only when merchant rules do not hit).
KEYWORD_CATEGORY_RULES: dict[str, tuple[str, ...]] = {
    "Groceries": (
        "supermarket", "hypermarket", "grocery store", "groceries", "kirana",
        "provision store", "departmental store", "vegetable market", "dairy farm",
        "fruit mart", "organic grocery",
    ),
    "Dining & Food": (
        "restaurant", "bistro", "cafe", "coffee house", "coffee roasters",
        "bakery", "patisserie", "sweet mart", "mithai", "dhaba", "tiffin",
        "catering", "food court", "pizzeria", "biryani house", "dine in",
    ),
    "Travel & Fuel": (
        "petrol pump", "fuel station", "filling station", "petrol bunk",
        "shell petrol", "shell diesel", "unleaded petrol", "diesel refill",
        "petrol refill", "airlines", "airways", "boarding pass", "flight ticket",
        "railway", "train ticket", "pnr", "cab fare", "auto fare", "taxi fare",
        "airport drop", "toll plaza", "fastag", "parking fee", "car rental",
        "hotel stay", "room tariff",
    ),
    "Bills & Utilities": (
        "electricity bill", "power bill", "electric supply", "energy charges",
        "kilowatt", "kwh", "water bill", "water supply", "sewerage",
        "broadband", "fiber plan", "fibernet", "postpaid bill", "mobile recharge",
        "telecom", "lpg refill", "gas cylinder", "piped gas", "dth recharge",
        "cable tv", "municipal tax", "property tax",
    ),
    "Healthcare": (
        "pharmacy", "medical store", "chemist", "druggist", "hospital",
        "clinic", "polyclinic", "nursing home", "diagnostics", "diagnostic centre",
        "diagnostic center", "pathology", "blood test", "x ray", "mri scan",
        "ct scan", "dental", "ophthalmology", "optometry", "consultation fee",
        "doctor fee", "prescription", "glucometer",
    ),
    "Entertainment": (
        "movie ticket", "movie tickets", "cinema", "multiplex", "imax",
        "box office", "theatre", "theater", "concert", "streaming",
        "ott subscription", "amusement park", "theme park", "bowling",
    ),
    "Office & Education": (
        "bookstore", "book store", "bookshop", "stationery", "stationary",
        "tuition", "coaching", "course fee", "certification", "university",
        "college fee", "school fee", "coworking", "co working", "office supplies",
        "printer cartridge", "toner", "photocopy", "xerox", "software license",
        "cloud hosting", "domain renewal",
    ),
    "Shopping": (
        "retail store", "apparel", "footwear", "garments", "menswear",
        "womenswear", "home decor", "furniture", "eyewear", "opticals",
        "jewellery", "jewelry", "consumer electronics",
    ),
    "Other": (
        "home cleaning", "deep cleaning", "pest control", "ac service",
        "ac maintenance", "appliance repair", "plumbing", "electrician",
        "carpenter", "laundry", "dry cleaning", "courier", "packers and movers",
        "donation", "charity", "society maintenance",
    ),
}

# Consolidated inspectable seed rule dictionary across all 9 default categories.
SEED_RULE_DICTIONARY: dict[str, dict[str, tuple[str, ...]]] = {
    category: {
        "merchants": CORE_MERCHANT_RULES.get(category, ()),
        "keywords": KEYWORD_CATEGORY_RULES.get(category, ()),
    }
    for category in DEFAULT_CATEGORY_NAMES
}

# ---------------------------------------------------------------------------
# Labeled ML Seed Corpus (~171 snippets across 9 default categories)
# ---------------------------------------------------------------------------

SEED_TRAINING_SNIPPETS: tuple[tuple[str, str], ...] = (
    # Groceries (19)
    ("dmart ready avenue supermarts aashirvaad select atta 10kg fortune sunlite oil 5l toor dal", "Groceries"),
    ("bigbasket fresh fruits alphonso mangoes cold pressed sesame oil organic vegetables dairy", "Groceries"),
    ("blinkit 10 minute delivery amul taaza milk bread butter eggs paneer coriander", "Groceries"),
    ("zepto instant grocery fresh tomatoes onions potatoes curd green chillies", "Groceries"),
    ("swiggy instamart basmati rice 5kg moong dal surf excel detergent dishwasher liquid", "Groceries"),
    ("jiomart reliance fresh pantry staples wheat flour sugar salt mustard oil", "Groceries"),
    ("reliance smart bazaar groceries breakfast oats cornflakes honey peanut butter", "Groceries"),
    ("more supermarket fresh bananas apples grapes spinach broccoli mushrooms", "Groceries"),
    ("spencers retail store tea leaves tata tea gold nescafe milk tetra pack biscuits", "Groceries"),
    ("natures basket gourmet olive oil sourdough loaf cheddar cheese avocados berries", "Groceries"),
    ("milkbasket morning milk subscription fresh buffalo milk paneer coconut water", "Groceries"),
    ("country delight natural farm milk desi ghee dahi cow milk morning delivery", "Groceries"),
    ("licious fresh chicken breast mutton curry cut prawns marinated fillets eggs", "Groceries"),
    ("freshtohome antibiotic free fish fillets chicken wings prawns farm eggs", "Groceries"),
    ("sri lakshmi kirana store rice 25kg jaggery tamarind red chilli powder turmeric", "Groceries"),
    ("annapurna provision store cooking oil poha rava suji besan roasted chana", "Groceries"),
    ("whole foods market organic produce kale almond milk quinoa berries yogurt", "Groceries"),
    ("trader joes grocery receipt frozen vegetables pasta sauce olive oil trail mix", "Groceries"),
    ("costco wholesale bulk paper towels rice coffee beans laundry pods frozen fruit", "Groceries"),
    # Dining & Food (19)
    ("swiggy food delivery paneer tikka biryani bowl masala chaas packaging delivery fee", "Dining & Food"),
    ("zomato dinner order butter chicken garlic naan combo hyderabadi dum biryani", "Dining & Food"),
    ("blue tokai coffee roasters iced pour over cortado sourdough avocado toast", "Dining & Food"),
    ("starbucks coffee cafe latte caramel macchiato chocolate croissant muffin", "Dining & Food"),
    ("third wave coffee cold brew espresso tonic bagel cream cheese brownie", "Dining & Food"),
    ("cafe coffee day cappuccino cold coffee garlic bread sandwich dine in", "Dining & Food"),
    ("dominos pizza margherita farmhouse pizza garlic breadsticks choco lava cake", "Dining & Food"),
    ("pizza hut pan pizza stuffed crust pasta beverage dine in restaurant", "Dining & Food"),
    ("mcdonalds mcaloo tikki burger mcflurry french fries coke meal combo", "Dining & Food"),
    ("kfc hot crispy chicken zinger burger popcorn chicken pepsi takeaway", "Dining & Food"),
    ("burger king whopper meal crispy veg burger onion rings soft drink", "Dining & Food"),
    ("haldirams restaurant chole bhature raj kachori masala dosa gulab jamun thali", "Dining & Food"),
    ("saravana bhavan south indian filter coffee idli vada sambar masala dosa", "Dining & Food"),
    ("barbeque nation buffet dinner grilled starters biryani dessert table service", "Dining & Food"),
    ("chaayos kulhad masala chai bun maska poha samosa snack order", "Dining & Food"),
    ("subway veggie delite footlong sub cookies fountain drink lunch", "Dining & Food"),
    ("bistro 24 restaurant penne arrabbiata wood fired pizza tiramisu mocktail", "Dining & Food"),
    ("sagar ratna family dining uttapam rava dosa sweet lassi restaurant gst", "Dining & Food"),
    ("uber eats chipotle burrito bowl guacamole chips restaurant delivery tip", "Dining & Food"),
    # Shopping (19)
    ("amazon india logitech mx master 3s wireless mouse anker 65w usb c gan charger", "Shopping"),
    ("flipkart online shopping samsung galaxy earbuds phone back cover tempered glass", "Shopping"),
    ("croma retail electronics sony wh ch720n noise cancelling headphones bluetooth speaker", "Shopping"),
    ("reliance digital lg 27 inch monitor hdmi cable mechanical keyboard webcam", "Shopping"),
    ("myntra fashion online cotton polo t shirt denim jeans running shoes sneakers", "Shopping"),
    ("ajio apparel mens slim fit chinos casual shirt leather belt", "Shopping"),
    ("nykaa beauty skincare sunscreen moisturizer vitamin c serum lipstick", "Shopping"),
    ("meesho home storage organizer bedsheet cushion covers kitchen rack", "Shopping"),
    ("tata cliq titan wristwatch analog leather strap gift box", "Shopping"),
    ("vijay sales microwave oven electric kettle mixer grinder kitchen appliance", "Shopping"),
    ("ikea furniture study desk ergonomic office chair table lamp storage shelf", "Shopping"),
    ("decathlon sports quechua backpack trekking shoes yoga mat resistance bands", "Shopping"),
    ("zara clothing blazer formal trousers women handbag fashion store", "Shopping"),
    ("shoppers stop ethnic kurta formal shirt perfume wallet department store", "Shopping"),
    ("lenskart vincent chase eyeglasses blue cut prescription lenses frame", "Shopping"),
    ("apple store iphone silicone case magsafe charger airpods retail invoice", "Shopping"),
    ("pepperfry solid wood coffee table bedside lamp home decor", "Shopping"),
    ("westside lifestyle clothing kurti cotton dress sandals apparel", "Shopping"),
    ("best buy target usb flash drive power bank smart watch retail receipt", "Shopping"),
    # Travel & Fuel (19)
    ("uber india premier airport drop auto city commute ride trip receipt", "Travel & Fuel"),
    ("ola cabs prime sedan pickup drop ride fare toll charges trip", "Travel & Fuel"),
    ("rapido bike taxi auto ride morning office commute fare", "Travel & Fuel"),
    ("irctc e ticketing indian railways vande bharat express pnr ac chair car", "Travel & Fuel"),
    ("indigo airlines 6e flight ticket bengaluru to delhi boarding pass baggage", "Travel & Fuel"),
    ("air india domestic flight e ticket seat selection airport tax", "Travel & Fuel"),
    ("vistara airlines economy class flight booking meal airport fee", "Travel & Fuel"),
    ("shell fuel station v power petrol 20l engine system additive full tank", "Travel & Fuel"),
    ("hpcl hindustan petroleum petrol pump unleaded petrol refill nozzle", "Travel & Fuel"),
    ("iocl indian oil xp95 petrol diesel fuel station receipt", "Travel & Fuel"),
    ("bpcl bharat petroleum speed petrol tank full highway fuel pump", "Travel & Fuel"),
    ("makemytrip flight hotel package booking convenience fee itinerary", "Travel & Fuel"),
    ("redbus volvo ac sleeper bus ticket overnight intercity travel", "Travel & Fuel"),
    ("namma metro dmrc smart card recharge metro rail station commute", "Travel & Fuel"),
    ("nhai fastag highway toll plaza deduction expressway trip", "Travel & Fuel"),
    ("oyo rooms hotel stay check in room tariff breakfast included", "Travel & Fuel"),
    ("marriott hotel accommodation room night tariff valet parking", "Travel & Fuel"),
    ("airbnb holiday home stay cleaning fee service fee reservation", "Travel & Fuel"),
    ("lyft chevron gas station unleaded fuel gallon airport shuttle ride", "Travel & Fuel"),
    # Bills & Utilities (19)
    ("bescom electricity bill domestic energy charges 310kwh fixed demand meter fee", "Bills & Utilities"),
    ("tata power mumbai electricity bill monthly unit consumption meter rent", "Bills & Utilities"),
    ("adani electricity monthly power bill consumer number meter reading kwh", "Bills & Utilities"),
    ("msedcl mahavitaran electricity utility bill energy charge wheeling charge", "Bills & Utilities"),
    ("bses rajdhani power limited residential electricity bill payment", "Bills & Utilities"),
    ("jiofiber postpaid 150mbps monthly broadband internet plan invoice", "Bills & Utilities"),
    ("reliance jio postpaid mobile bill 5g unlimited data voice plan", "Bills & Utilities"),
    ("bharti airtel xstream fiber broadband wifi monthly bill postpaid", "Bills & Utilities"),
    ("act fibernet high speed broadband monthly internet tariff", "Bills & Utilities"),
    ("bsnl landline broadband ftth bharat fiber monthly bill", "Bills & Utilities"),
    ("vodafone idea vi postpaid mobile plan monthly invoice telecom", "Bills & Utilities"),
    ("bwssb delhi jal board municipal water supply sewerage bill", "Bills & Utilities"),
    ("igl indraprastha gas piped natural gas png monthly domestic bill", "Bills & Utilities"),
    ("mahanagar gas limited png pipeline gas utility bill", "Bills & Utilities"),
    ("indane gas lpg 14.2kg domestic cooking gas cylinder refill receipt", "Bills & Utilities"),
    ("hp gas bharatgas lpg cylinder refill booking delivery receipt", "Bills & Utilities"),
    ("tata play dth monthly television channel pack recharge", "Bills & Utilities"),
    ("verizon at&t wireless mobile phone bill monthly statement", "Bills & Utilities"),
    ("comcast xfinity pg&e utility electric gas internet monthly bill", "Bills & Utilities"),
    # Healthcare (19)
    ("apollo pharmacy vitamin d3 multivitamin accu chek glucometer test strips", "Healthcare"),
    ("medplus pharmacy paracetamol 650mg azithromycin cough syrup tablets", "Healthcare"),
    ("pharmeasy online medicine order blood pressure monitor thermometer", "Healthcare"),
    ("tata 1mg prescription medicine insulin pen needles multivitamin capsules", "Healthcare"),
    ("netmeds pharmacy eye drops nasal spray bandages antiseptic cream", "Healthcare"),
    ("dr lal pathlabs cbc complete blood count lipid profile hba1c test", "Healthcare"),
    ("thyrocare diagnostic health checkup thyroid tsh vitamin b12 blood test", "Healthcare"),
    ("apollo hospital outpatient doctor consultation fee cardiology opd", "Healthcare"),
    ("fortis healthcare emergency clinic xray radiology pathology report", "Healthcare"),
    ("max healthcare physiotherapy session orthopedic consultation", "Healthcare"),
    ("manipal hospital dental scaling root canal consultation fee", "Healthcare"),
    ("practo online video doctor consultation specialist prescription", "Healthcare"),
    ("metropolis healthcare diagnostic centre urine culture liver function test", "Healthcare"),
    ("city medicals chemists antibiotic capsules antacid gel syrup", "Healthcare"),
    ("eye care ophthalmology clinic vision test eye drops prescription", "Healthcare"),
    ("guardian pharmacy surgical mask hand sanitizer pulse oximeter", "Healthcare"),
    ("wellness forever pharmacy protein supplement calcium tablets", "Healthcare"),
    ("cvs walgreens prescription refill allergy tablets ibuprofen pharmacy", "Healthcare"),
    ("dental clinic root canal crown checkup medical invoice", "Healthcare"),
    # Entertainment (19)
    ("bookmyshow imax 2d movie tickets online convenience fee weekend show", "Entertainment"),
    ("pvr inox multiplex cinema tickets caramel popcorn salted nachos", "Entertainment"),
    ("cinepolis movie hall tickets 3d glasses recliner seat booking", "Entertainment"),
    ("netflix standard hd monthly streaming subscription plan", "Entertainment"),
    ("spotify premium individual monthly music streaming plan", "Entertainment"),
    ("youtube premium ad free video music subscription billing", "Entertainment"),
    ("amazon prime video movie rental streaming entertainment channel", "Entertainment"),
    ("disney plus hotstar jiohotstar annual sports cricket streaming plan", "Entertainment"),
    ("jiocinema sonyliv zee5 ott web series subscription renewal", "Entertainment"),
    ("apple music apple tv plus monthly digital media subscription", "Entertainment"),
    ("playstation store ps5 digital game purchase dlc wallet top up", "Entertainment"),
    ("steam valve pc video game digital download indie bundle", "Entertainment"),
    ("xbox game pass ultimate monthly cloud gaming subscription", "Entertainment"),
    ("wonderla amusement theme park entry ticket water rides pass", "Entertainment"),
    ("paytm insider live music concert standup comedy event pass", "Entertainment"),
    ("district by zomato live dj concert festival entry ticket", "Entertainment"),
    ("audible kindle unlimited audiobook ebook monthly membership", "Entertainment"),
    ("smaaash bowling alley arcade games vr gaming zone receipt", "Entertainment"),
    ("amc theatres hulu movie night tickets concessions streaming", "Entertainment"),
    # Office & Education (19)
    ("udemy online certification course python machine learning bootcamp", "Office & Education"),
    ("crossword bookstores designing data intensive applications hardcover notebook pen set", "Office & Education"),
    ("staples office supplies a4 copier paper 500 sheets binder clips markers", "Office & Education"),
    ("coursera specialization monthly certificate machine learning subscription", "Office & Education"),
    ("unacademy plus exam preparation coaching subscription", "Office & Education"),
    ("sapna book house engineering textbook college reference guide stationery", "Office & Education"),
    ("wework awfis coworking space day pass meeting room booking", "Office & Education"),
    ("microsoft 365 business standard productivity suite annual license", "Office & Education"),
    ("google workspace business email cloud drive domain subscription", "Office & Education"),
    ("adobe creative cloud photoshop illustrator software license", "Office & Education"),
    ("github copilot jetbrains pycharm ide developer software license", "Office & Education"),
    ("notion figma canva pro team workspace design tool subscription", "Office & Education"),
    ("printo laser color printing spiral binding business cards brochure", "Office & Education"),
    ("hp ink cartridge laserjet toner refill office printer paper", "Office & Education"),
    ("university semester tuition fee examination registration receipt", "Office & Education"),
    ("college library textbook lab manual stationery notebook", "Office & Education"),
    ("oreilly learning technical books software architecture training", "Office & Education"),
    ("amazon web services aws cloud hosting server billing invoice", "Office & Education"),
    ("fedex office document laminating shredding office depot supplies", "Office & Education"),
    # Other (19)
    ("urban company split ac foam jet service home maintenance deep cleaning", "Other"),
    ("urbanclap plumber electrician carpenter home repair visit charge", "Other"),
    ("pest control service termite treatment residential apartment", "Other"),
    ("porter mini truck house shifting packers and movers local transport", "Other"),
    ("blue dart dtdc courier parcel shipping document dispatch", "Other"),
    ("tumbledry dry cleaning laundry ironing winter coat blanket", "Other"),
    ("local salon haircut beard trim grooming parlor service", "Other"),
    ("car wash interior vacuum detailing service center", "Other"),
    ("apartment rwa monthly society maintenance common area charge", "Other"),
    ("notary public affidavit stamp paper legal attestation fee", "Other"),
    ("charity foundation ngo relief fund donation receipt", "Other"),
    ("municipal corporation birth certificate application processing fee", "Other"),
    ("tailor clothing alteration stitching trouser hem fee", "Other"),
    ("key maker duplicate house key locksmith emergency service", "Other"),
    ("watch repair battery replacement strap adjustment service", "Other"),
    ("shoe repair cobbler leather polish heel replacement", "Other"),
    ("appliance technician washing machine refrigerator repair spare part", "Other"),
    ("florist flower bouquet anniversary gift wrapping miscellaneous", "Other"),
    ("general miscellaneous cash voucher uncategorized service fee", "Other"),
)


# ---------------------------------------------------------------------------
# Text & Merchant Normalization Helpers
# ---------------------------------------------------------------------------


def _normalize_tokens_text(text: str | None) -> str:
    """Lowercase, fold apostrophes, and collapse non-alphanumeric runs to single spaces."""
    if not text:
        return ""
    folded = text.lower().replace("'", "").replace("\u2019", "")
    cleaned = re.sub(r"[^a-z0-9]+", " ", folded)
    return " ".join(cleaned.split())


def _normalize_merchant(merchant_name: str | None) -> str:
    """Return normalized merchant name or empty string for blank/placeholder names."""
    norm = _normalize_tokens_text(merchant_name)
    if norm in _UNKNOWN_MERCHANTS:
        return ""
    return norm


def _canonical_merchant(norm_merchant: str) -> str:
    """Strip trailing legal entity suffixes and trailing branch numbers for matching."""
    if not norm_merchant:
        return ""
    tokens = [tok for tok in norm_merchant.split() if tok not in _LEGAL_SUFFIX_TOKENS]
    while len(tokens) > 1 and tokens[-1].isdigit() and len(tokens[-1]) >= 2:
        tokens.pop()
    return " ".join(tokens) if tokens else norm_merchant


def _extract_line_item_descriptions(line_items: list[Any] | None) -> str:
    """Extract space-joined descriptions from dict or object line items."""
    if not line_items:
        return ""
    parts: list[str] = []
    for item in line_items:
        if isinstance(item, dict):
            desc = item.get("description")
        else:
            desc = getattr(item, "description", None)
        if desc:
            cleaned = str(desc).strip()
            if cleaned:
                parts.append(cleaned)
    return " ".join(parts)


def _contains_phrase(text_norm: str, phrase_norm: str) -> bool:
    """Return True if phrase_norm occurs as a full-word boundary match inside text_norm."""
    if not text_norm or not phrase_norm:
        return False
    return bool(re.search(rf"(?<!\w){re.escape(phrase_norm)}(?!\w)", text_norm))


def _contains_raw_pattern(raw_lower: str, pattern: str) -> bool:
    """Match a literal brand pattern on raw lowercased text with non-alnum boundaries."""
    if not raw_lower or not pattern:
        return False
    return bool(re.search(rf"(?<![a-z0-9]){re.escape(pattern)}(?![a-z0-9])", raw_lower))


# ---------------------------------------------------------------------------
# Priority 1: User Feedback History Lookup
# ---------------------------------------------------------------------------


def _extract_feedback_merchant(text_features: str) -> tuple[str, bool]:
    """Return (normalized_merchant, had_explicit_delimiter) from feedback text_features."""
    if " | " in text_features:
        merchant_part = text_features.split(" | ", 1)[0]
        return _normalize_merchant(merchant_part), True
    return _normalize_merchant(text_features), False


def _match_feedback_history(
    feedback_rows: list[CategorizerFeedback],
    norm_merchant: str,
    cat_by_lower: dict[str, Category],
) -> tuple[Category, float] | None:
    """Find strong merchant-level match in user's CategorizerFeedback history."""
    if not norm_merchant or not feedback_rows or not cat_by_lower:
        return None

    canon_merchant = _canonical_merchant(norm_merchant)
    if not canon_merchant:
        return None

    # Order newest-first so recency gently breaks ties or recent reversals win cleanly.
    ordered_rows = sorted(
        feedback_rows,
        key=lambda row: (row.created_at, row.id),
        reverse=True,
    )

    category_scores: dict[int, float] = defaultdict(float)
    category_best_sim: dict[int, float] = {}
    category_obj: dict[int, Category] = {}

    for rank, fb in enumerate(ordered_rows):
        chosen_key = (fb.chosen_category or "").strip().lower()
        cat = cat_by_lower.get(chosen_key)
        if cat is None:
            continue

        fb_merchant, _ = _extract_feedback_merchant(fb.text_features or "")
        if not fb_merchant:
            continue
        fb_canon = _canonical_merchant(fb_merchant)

        sim = 0.0
        if fb_merchant == norm_merchant:
            sim = 1.0
        elif fb_canon and fb_canon == canon_merchant and len(canon_merchant) >= 3:
            sim = 0.98
        elif len(canon_merchant) >= 5 and len(fb_canon) >= 5 and canon_merchant[0] == fb_canon[0]:
            ratio = fuzz.token_sort_ratio(canon_merchant, fb_canon)
            if ratio >= 90.0:
                sim = 0.94

        if sim <= 0.0:
            continue

        # Weight recent feedback higher; on 1-vs-1 tie newest feedback wins cleanly.
        recency_weight = 1.0 + 0.35 / (1.0 + rank)
        category_scores[cat.id] += sim * recency_weight
        category_best_sim[cat.id] = max(category_best_sim.get(cat.id, 0.0), sim)
        category_obj[cat.id] = cat

    if not category_scores:
        return None

    winner_id = max(category_scores, key=lambda cid: category_scores[cid])
    best_sim = category_best_sim[winner_id]
    confidence = 0.98 if best_sim >= 0.98 else 0.95
    return category_obj[winner_id], confidence


# ---------------------------------------------------------------------------
# Priority 2: Custom User Categories & Tier 1 Deterministic Rules
# ---------------------------------------------------------------------------


def _singular_plural_variants(token: str) -> set[str]:
    """Generate simple singular/plural variants for custom category keyword matching."""
    variants = {token}
    if len(token) >= 4:
        if token.endswith("ies"):
            variants.add(token[:-3] + "y")
        elif token.endswith("es") and len(token) >= 5:
            variants.add(token[:-2])
        elif token.endswith("s") and not token.endswith("ss"):
            variants.add(token[:-1])
        else:
            variants.add(token + "s")
    return variants


def _match_custom_category(
    categories: list[Category],
    merchant_norm: str,
    items_norm: str,
    raw_norm: str,
) -> tuple[Category, float] | None:
    """Match user-created custom categories via category name phrases, tokens, and synonyms."""
    custom_cats = [
        cat
        for cat in categories
        if cat.name.strip().lower() not in _DEFAULT_CATEGORY_NAMES_LOWER
    ]
    if not custom_cats:
        return None

    best_cat: Category | None = None
    best_score = 0.0
    best_conf = 0.0

    for cat in custom_cats:
        cat_norm = _normalize_tokens_text(cat.name)
        if not cat_norm:
            continue

        score = 0.0
        conf = 0.0

        # Exact full category phrase match
        if _contains_phrase(merchant_norm, cat_norm):
            score += 4.0
            conf = max(conf, 0.95)
        elif _contains_phrase(items_norm, cat_norm):
            score += 3.5
            conf = max(conf, 0.94)
        elif _contains_phrase(raw_norm, cat_norm):
            score += 2.8
            conf = max(conf, 0.91)

        # Meaningful tokens + curated synonyms
        tokens = [
            tok
            for tok in cat_norm.split()
            if len(tok) >= 3 and tok not in _CUSTOM_STOPWORDS
        ]
        matched_tokens: set[str] = set()
        for tok in tokens:
            candidates = _singular_plural_variants(tok) | set(_CUSTOM_SYNONYMS.get(tok, ()))
            for cand in candidates:
                if _contains_phrase(merchant_norm, cand):
                    matched_tokens.add(tok)
                    score += 2.2
                    conf = max(conf, 0.93)
                    break
                if _contains_phrase(items_norm, cand):
                    matched_tokens.add(tok)
                    score += 1.8
                    conf = max(conf, 0.91)
                    break
                if _contains_phrase(raw_norm, cand):
                    matched_tokens.add(tok)
                    score += 1.2
                    conf = max(conf, 0.89)
                    break

        if score > best_score:
            best_score = score
            best_cat = cat
            best_conf = conf

    if best_cat is None:
        return None
    return best_cat, round(min(0.96, max(0.88, best_conf)), 4)


def _match_tier1_rules(
    merchant_norm: str,
    merchant_raw_lower: str,
    items_norm: str,
    raw_norm: str,
    full_norm: str,
    full_raw_lower: str,
) -> tuple[str, float] | None:
    """Apply deterministic compound merchant, core merchant, and domain keyword rules."""
    # 1. Compound/disambiguated merchant rules (merchant_name first, then full text)
    for target_text_norm, target_raw, conf in (
        (merchant_norm, merchant_raw_lower, 0.96),
        (full_norm, full_raw_lower, 0.92),
    ):
        if not target_text_norm and not target_raw:
            continue
        for category_name, patterns in COMPOUND_MERCHANT_RULES:
            for pattern in patterns:
                pat_norm = _normalize_tokens_text(pattern)
                if (pat_norm and _contains_phrase(target_text_norm, pat_norm)) or _contains_raw_pattern(
                    target_raw, pattern
                ):
                    return category_name, conf

    # 2. Core merchant brand rules on merchant_name
    if merchant_norm or merchant_raw_lower:
        for category_name, patterns in CORE_MERCHANT_RULES.items():
            for pattern in patterns:
                pat_norm = _normalize_tokens_text(pattern)
                if (pat_norm and _contains_phrase(merchant_norm, pat_norm)) or _contains_raw_pattern(
                    merchant_raw_lower, pattern
                ):
                    return category_name, 0.95

    # 3. Core merchant brand rules across full text (excluding ambiguous short tokens)
    if full_norm or full_raw_lower:
        for category_name, patterns in CORE_MERCHANT_RULES.items():
            for pattern in patterns:
                if pattern in _STRICT_MERCHANT_ONLY_TOKENS:
                    continue
                pat_norm = _normalize_tokens_text(pattern)
                if (pat_norm and _contains_phrase(full_norm, pat_norm)) or _contains_raw_pattern(
                    full_raw_lower, pattern
                ):
                    return category_name, 0.92

    # 4. High-precision domain keyword rules (weighted across merchant, line items, raw text)
    keyword_scores: dict[str, float] = defaultdict(float)
    keyword_hits: dict[str, int] = defaultdict(int)
    for category_name, keywords in KEYWORD_CATEGORY_RULES.items():
        for kw in keywords:
            kw_norm = _normalize_tokens_text(kw)
            if not kw_norm:
                continue
            if _contains_phrase(merchant_norm, kw_norm):
                keyword_scores[category_name] += 2.2
                keyword_hits[category_name] += 1
            elif _contains_phrase(items_norm, kw_norm):
                keyword_scores[category_name] += 1.5
                keyword_hits[category_name] += 1
            elif _contains_phrase(raw_norm, kw_norm):
                keyword_scores[category_name] += 1.0
                keyword_hits[category_name] += 1

    if keyword_scores:
        best_category = max(
            keyword_scores,
            key=lambda cat: (keyword_scores[cat], keyword_hits[cat]),
        )
        score = keyword_scores[best_category]
        hits = keyword_hits[best_category]
        if score >= 3.0 or hits >= 3:
            conf = 0.92
        elif score >= 2.0 or hits >= 2:
            conf = 0.90
        else:
            conf = 0.89
        return best_category, conf

    return None


# ---------------------------------------------------------------------------
# Priority 3: TF-IDF + LogisticRegression Classifier
# ---------------------------------------------------------------------------


@lru_cache(maxsize=64)
def _fit_ml_pipeline(
    feedback_signature: tuple[tuple[str, str], ...],
) -> tuple[TfidfVectorizer, LogisticRegression]:
    """Train and cache TfidfVectorizer + LogisticRegression on seed corpus + 4x feedback."""
    texts: list[str] = [_normalize_tokens_text(text) for text, _ in SEED_TRAINING_SNIPPETS]
    labels: list[str] = [label for _, label in SEED_TRAINING_SNIPPETS]
    weights: list[float] = [1.0] * len(SEED_TRAINING_SNIPPETS)

    for fb_text, fb_label in feedback_signature:
        norm_fb_text = _normalize_tokens_text(fb_text)
        if not norm_fb_text:
            continue
        texts.append(norm_fb_text)
        labels.append(fb_label)
        weights.append(4.0)

    vectorizer = TfidfVectorizer(ngram_range=(1, 2), lowercase=True)
    x_train = vectorizer.fit_transform(texts)
    classifier = LogisticRegression(max_iter=300, C=3.5)
    classifier.fit(x_train, labels, sample_weight=weights)
    return vectorizer, classifier


def _predict_with_ml(
    feedback_rows: list[CategorizerFeedback],
    cat_by_lower: dict[str, Category],
    merchant_norm: str,
    items_norm: str,
    raw_norm: str,
) -> tuple[str, float]:
    """Predict category label and probability using TF-IDF + LogisticRegression."""
    # Only include feedback whose chosen category still exists (unless user has no categories).
    feedback_pairs: list[tuple[str, str]] = []
    for fb in feedback_rows:
        chosen = (fb.chosen_category or "").strip()
        text = (fb.text_features or "").strip()
        if not chosen or not text:
            continue
        if cat_by_lower and chosen.lower() not in cat_by_lower:
            continue
        feedback_pairs.append((text, chosen))

    query_parts = [part for part in (merchant_norm, merchant_norm, items_norm, raw_norm) if part]
    query_text = " ".join(query_parts).strip()
    if not query_text:
        return "Other", 0.35

    vectorizer, classifier = _fit_ml_pipeline(tuple(feedback_pairs))
    x_query = vectorizer.transform([query_text])
    if x_query.nnz == 0:
        return "Other", 0.35

    probs = classifier.predict_proba(x_query)[0]
    best_idx = int(probs.argmax())
    best_label = str(classifier.classes_[best_idx])
    best_prob = float(probs[best_idx])

    if best_prob < 0.18:
        other_idx_list = [i for i, cls in enumerate(classifier.classes_) if str(cls).lower() == "other"]
        fallback_prob = float(probs[other_idx_list[0]]) if other_idx_list else best_prob
        return "Other", round(fallback_prob, 4)

    return best_label, round(best_prob, 4)


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def _resolve_user_category(
    label: str | None,
    cat_by_lower: dict[str, Category],
) -> tuple[int | None, str | None]:
    """Map predicted category label to user's Category.id case-insensitively with Other fallback."""
    if not cat_by_lower:
        return None, label

    if label:
        matched = cat_by_lower.get(label.strip().lower())
        if matched is not None:
            return matched.id, matched.name

    other_cat = cat_by_lower.get("other")
    if other_cat is not None:
        return other_cat.id, other_cat.name

    return None, label


def predict_category(
    db: Session,
    user_id: int,
    merchant_name: str,
    raw_text: str,
    line_items: list[dict] | None = None,
) -> tuple[int | None, str | None, float, str]:
    """Predict expense category using feedback history, rules, and TF-IDF + LogisticRegression."""
    categories = list(
        db.scalars(select(Category).where(Category.user_id == user_id)).all()
    )
    cat_by_lower: dict[str, Category] = {
        cat.name.strip().lower(): cat for cat in categories if cat.name and cat.name.strip()
    }

    raw_head = (raw_text or "").strip()[:500]
    items_raw = _extract_line_item_descriptions(line_items)

    merchant_norm = _normalize_merchant(merchant_name)
    merchant_raw_lower = (merchant_name or "").strip().lower()
    if _normalize_tokens_text(merchant_raw_lower) in _UNKNOWN_MERCHANTS:
        merchant_raw_lower = ""

    items_norm = _normalize_tokens_text(items_raw)
    raw_norm = _normalize_tokens_text(raw_head)
    full_norm = " ".join(part for part in (merchant_norm, items_norm, raw_norm) if part)
    full_raw_lower = " ".join(
        part for part in (merchant_raw_lower, items_raw.lower(), raw_head.lower()) if part
    )

    feedback_rows = list(
        db.scalars(
            select(CategorizerFeedback).where(CategorizerFeedback.user_id == user_id)
        ).all()
    )

    # Priority 1: Exact/strong user CategorizerFeedback history for normalized merchant
    fb_match = _match_feedback_history(feedback_rows, merchant_norm, cat_by_lower)
    if fb_match is not None:
        matched_cat, confidence = fb_match
        return matched_cat.id, matched_cat.name, round(confidence, 4), "feedback"

    # Priority 2A: Custom user category name/keyword match
    custom_match = _match_custom_category(categories, merchant_norm, items_norm, raw_norm)
    if custom_match is not None:
        matched_cat, confidence = custom_match
        return matched_cat.id, matched_cat.name, round(confidence, 4), "rule"

    # Priority 2B: Tier 1 merchant & domain keyword rules
    rule_match = _match_tier1_rules(
        merchant_norm=merchant_norm,
        merchant_raw_lower=merchant_raw_lower,
        items_norm=items_norm,
        raw_norm=raw_norm,
        full_norm=full_norm,
        full_raw_lower=full_raw_lower,
    )
    if rule_match is not None:
        label, confidence = rule_match
        cat_id, cat_name = _resolve_user_category(label, cat_by_lower)
        return cat_id, cat_name, round(confidence, 4), "rule"

    # Priority 3: TF-IDF + LogisticRegression on seed corpus + 4x weighted user feedback
    ml_label, ml_conf = _predict_with_ml(
        feedback_rows=feedback_rows,
        cat_by_lower=cat_by_lower,
        merchant_norm=merchant_norm,
        items_norm=items_norm,
        raw_norm=raw_norm,
    )
    cat_id, cat_name = _resolve_user_category(ml_label, cat_by_lower)
    return cat_id, cat_name, round(ml_conf, 4), "ml"


def record_category_feedback(
    db: Session,
    user_id: int,
    merchant_name: str,
    raw_text: str,
    predicted_category: str | None,
    chosen_category_id: int | None,
) -> None:
    """Persist user category confirmation/correction for future personalized ML predictions."""
    if chosen_category_id is None:
        return

    chosen = db.scalar(
        select(Category).where(
            Category.id == chosen_category_id,
            Category.user_id == user_id,
        )
    )
    if chosen is None:
        return

    norm_merchant = _normalize_merchant(merchant_name)
    raw_snippet = _normalize_tokens_text((raw_text or "").strip()[:500])

    has_useful_merchant = bool(norm_merchant)
    pred_clean = predicted_category.strip() if predicted_category else None
    category_changed = pred_clean is None or chosen.name.strip().lower() != pred_clean.lower()

    if not (category_changed or has_useful_merchant):
        return

    if norm_merchant and raw_snippet:
        text_features = f"{norm_merchant} | {raw_snippet}"
    elif norm_merchant:
        text_features = norm_merchant
    elif raw_snippet:
        text_features = raw_snippet
    else:
        return

    feedback = CategorizerFeedback(
        user_id=user_id,
        text_features=text_features,
        predicted_category=pred_clean[:120] if pred_clean else None,
        chosen_category=chosen.name[:120],
    )
    db.add(feedback)
    db.commit()
