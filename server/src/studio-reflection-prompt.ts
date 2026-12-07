// Everything the models are told about the floor reflection, in one place. Pure text, no I/O.
//
//   REFLECTION_GUIDE    how to tell the jewelry from its reflection; shared by all three stages
//   REFLECTION_BY_TYPE  what it looks like per jewelry type
//   REFLECTION_ANALYSIS / REFLECTION_EDIT / REFLECTION_INSPECTION   what each stage does with it
//
// Written from failures in real frames. The earlier tests (FLOOR_REFLECTION_TESTS in studio-prompts.ts) were wrong in
// three ways: they presumed a reflection exists (one was reported under hanging necklaces and a brooch that have none);
// they said nothing above the contact line is reflection (a rear row and clasp reflect INSIDE the loop, above the front
// row's contact); and they required the reflection to be dimmer (reflected stones can be as bright as the real ones).
// When this text changes, raise the three *_PROMPT_VERSION values in studio-prompts.ts.
import type { Category } from "./studio-prompts.ts";

export const REFLECTION_GUIDE = `WHAT A FLOOR REFLECTION IS

Many originals are photographed on black glossy acrylic or glass, which acts as a horizontal mirror. The camera then records two things: the physical jewelry, and an upside-down image of it in the surface. That second image is the floor reflection. It is not an object. Nobody could pick it up.

Other originals have no floor reflection: the piece hangs, floats on plain black, or its surroundings were already cleaned. A black background alone is not evidence of a reflection.

Three things are called "reflection". Keep them apart:
- Floor reflection: the upside-down image of the piece in the surface around and beneath it. Never part of the product.
- Metal reflections: highlights and dark bands on the polished metal itself. Part of the product.
- Gemstone reflections: facet patterns, sparkle and colour inside the stones. Part of the product.

STEP 1: IS THERE A FLOOR REFLECTION AT ALL?

Look for at least one mirrored pair: a physical element and a second, upside-down image of that same element beneath it, both actually visible in the picture. If no such pair can be pointed out, there is no floor reflection and every visible part is jewelry. Do not assume one because the background is black, because a part is low in the frame, or because one would be expected.

STEP 2: WHERE DOES THE PIECE TOUCH THE SURFACE?

Contact is local. Each part that touches the surface has its own contact point, and its reflection begins directly beneath that point. Contact points are usually not at one height:
- A loop seen at an angle touches along a curve: lowest in the picture at the front, higher at the sides, highest at the back.
- In a pair, the piece further from the camera touches higher in the picture than the nearer one.
- A part that does not touch the surface, such as a raised head or clasp, has a gap between itself and its reflection.
So a single horizontal line across the picture does not separate jewelry from reflection.

STEP 3: TEST EACH DOUBTFUL ELEMENT

Deciding evidence:
- Mirrored pair. It repeats a physical element that is directly above it at nearly the same horizontal position, with the same width and spacing.
- Reversed order. Reading down from the contact point, the parts appear in the opposite order to the piece: what is lowest on the piece comes first, what is highest comes last. Prong tips, points and posts point the opposite way.
- No attachment. No metal joins it to the piece. It only meets the piece at the contact point, or is separated by a thin dark gap.

Supporting evidence, often present but not required:
- Dimmer, lower in contrast, softer, tinted by the surface, or fading with distance from the contact point.
- Cut off by the frame edge while the piece itself is complete.

Brightness does not decide. A mirror shows the piece from below, so a reflected stone can be as bright as the real one, can flash where the real one is dark, and can show a different facet pattern. A bright, sharp, upside-down copy is still a floor reflection.

STEP 4: LOOK IN THE PLACES THAT ARE USUALLY MISSED

- Directly beneath the lowest row or edge, where the reflection touches the piece and looks like a second row, a thicker band or deeper settings.
- Inside the opening of a loop: the rear row, clasp and safety catch reflect in the surface visible through the opening. These reflections are higher in the picture than the front row, and are still floor reflections.
- At the left and right ends of a curved piece, where the piece and its reflection meet in a narrow wedge.
- Between and behind the pieces of a pair.
- Isolated bright specks, short arcs or ghost outlines beneath the piece, and dark smudges or ovals at the contact point.

STEP 5: PROTECT THE REAL PARTS

These are physical even when they are low in the picture or dark:
- A gemstone, drop, setting or tip at the bottom of the piece that has no upside-down copy of itself. A part whose colour or shape does not occur directly above it is not a reflection of what is above it.
- The far side of a loop seen through its opening: joined to the near side at both ends, in normal perspective.
- A genuine second row or strand: joined by metal along its length, and the same way up as the first.
- The lower half of a stone, the underside of a setting, the gallery, and a shank that runs out of the frame.

COUNT

Count pieces, rows, strands, stones across the front, clasps and posts from the physical jewelry only. If the count doubles when the lower part is included, the lower part is a floor reflection.`;

export const REFLECTION_BY_TYPE: Record<Category, string> = {
  ring: "Ring: a standing ring touches at the bottom of its shank; the reflection is a second band curving the other way beneath it, sometimes with an inverted head further down. A ring lying with its head towards the camera touches at the head and the shank: the reflection is a second centre stone and halo directly beneath the real one, often equally bright, with reflected shoulders spreading beneath the real shoulders. An eternity band shows one row of stones; a second row of the same stones beneath it is reflection. A split shank, pavé shoulders, gallery and basket are physical.",
  earrings: "Earrings: each earring has its own contact point and its own reflection; the further earring's is higher in the picture. A stud's reflection is a second stone directly beneath the real one, often equally bright, with its post or butterfly back inverted. A hoop's reflection is an arch opening downward beneath the hoop, often cut off by the frame. Two earrings stay two: any third or fourth shape beneath them is reflection. The full lower curve of each hoop, and drops that hang from an earring, are physical.",
  pendant: "Pendant: a hanging pendant has no floor reflection; its lowest stone, prongs and tip are physical and stay complete. Only a pendant resting on the surface reflects: an inverted stone beneath the real one, with the bail at the far end.",
  necklace: "Necklace: a hanging necklace, or one shown as a single open curve on plain black, has no floor reflection; the whole curve is physical. Only a necklace lying on a glossy surface reflects: a second curve beneath and parallel to the real one. Count strands from the physical chain.",
  bracelet: "Bracelet: a tennis or line bracelet has one row of stones. Seen at an angle it shows its front row, and its rear row through the opening, joined at both ends. The front row's reflection is a second row directly beneath it, stone under stone, touching it so closely that the two look like a two-row bracelet. The rear row and clasp also reflect inside the opening, beneath the rear row and above the front row: a second line of settings or an inverted clasp there is reflection. An open clasp end resting on the surface has its own separate reflection beneath it. The real front row, real rear row and one clasp stay.",
  other: "Other jewelry: first decide whether there is any mirrored pair. A brooch or other piece shown on plain black often has no floor reflection, and its lowest gemstone, leaf or tip is physical. If it does rest on a glossy surface, the reflection is the upside-down copy beneath each point of contact.",
};

const types = (Object.keys(REFLECTION_BY_TYPE) as Category[]).map((c) => `- ${REFLECTION_BY_TYPE[c]}`).join("\n");

/** Stage A: find and report it. */
export const REFLECTION_ANALYSIS = `${REFLECTION_GUIDE}

REPORTING THE REFLECTION

Both mistakes are serious: a missed reflection becomes an extra row of jewelry in the product photograph, and an imagined one causes a real gemstone to be erased.

- REFLECTION: list every mirrored pair you can see, as "reflected element (where it is) = mirrors physical element (where it is)". Include pairs inside openings and at the ends. If you cannot name a pair, write none.
- REFLECTION HANDLING: REMOVE_COMPLETELY only when REFLECTION names at least one pair. Otherwise NONE_VISIBLE, which is a normal and correct answer.
- CONTACT LINE: the height of the lowest point where the physical jewelry touches the surface, which is the bottom of the nearest real part and the top of its reflection. Place it beneath the real stones, not through them and not beneath the reflected ones. Reflections inside an opening may be higher than this line.
- REAL PARTS NEAR THE FLOOR: name the lowest physical stones, settings and tips, and the rear parts seen through openings.
- PHYSICAL JEWELRY: begin with the counts of pieces and of rows or strands, reflection excluded.`;

/** Stage B: leave it out. */
export const REFLECTION_EDIT = `This is the most common failure of this task. Identify the floor reflection in IMAGE T before rendering anything.

${REFLECTION_GUIDE}

FLOOR REFLECTION BY JEWELRY TYPE

${types}

RENDER ONLY THE PHYSICAL JEWELRY

Treat the result as the physical jewelry cut out of IMAGE T and placed on empty white. It stands on nothing: there is no table, floor, glass or glossy surface in the result, so nothing exists that could reflect it or receive its shadow.

1. Decide which parts of IMAGE T are physical jewelry, using the steps above.
2. Render those parts, complete down to their true lower edge, with each stone, setting and shank keeping its natural rounded shape.
3. Everything else is pure white: beneath the piece, inside its openings, between the pieces of a pair, and at its ends. The white begins immediately at the edge of the metal and stones.

Do not convert a reflection into jewelry. A reflected row never becomes a second row, a deeper setting, a thicker band, a gallery or an underside.

Do not fade, blur, lighten or shorten the reflection. A faint reflection is still a failure. It is absent.

Do not add a new one. Product photographs often have a soft reflection, glow, grey haze, coloured tint or contact shadow under the piece; this one has none of them.

Do not apply a horizontal cutoff. Follow the real lower contour of the piece, which is usually curved.

If IMAGE T has no floor reflection, remove nothing from the piece: its lowest gemstone, drop or tip stays complete.

WHEN THE REQUEST SAYS THE REFLECTION WAS PAINTED OUT

The copy of IMAGE T then had most of its reflection covered with the surface colour by an automatic step that works along a straight horizontal line. The plain dark area beneath is empty: do not refill it. A straight, flat lower edge is a trace of that step, not the shape of the jewelry: give the lowest stones and settings the natural lower contour that their visible part and neighbouring stones show. Reflection can remain above the line, at the left and right ends and inside openings, and as specks beneath it: leave all of it out.`;

/** Final self-check lines of Stage B. */
export const REFLECTION_EDIT_CHECKS = `- Floor reflection: look directly beneath the piece, inside its openings, at its left and right ends and between pieces. If any stone, row, band, clasp, post or bail appears a second time upside down, at any brightness, it must not be there.
- A new soft reflection, glow, haze, tint or shadow beneath the piece: the white must begin right at its lower edge.
- More rows, bands, strands, clasps or pieces than the physical jewelry has.
- A physical part erased or cut off as if it were reflection: the lowest gemstone, the real front row, the rear row, the bottom of a hoop or shank, a drop; or a flat, sliced lower edge.`;

/** Stage C: look for what remained, what was added and what was wrongly erased. */
export const REFLECTION_INSPECTION = `- Floor reflection in G, finding REFLECTION. Look beneath the piece, inside its openings, at its ends and between pieces for:
  (a) an upside-down copy from IMAGE T that is still visible, at any brightness;
  (b) a new soft reflection, glow, haze or tint beneath the piece, even a faint one;
  (c) a reflection turned into jewelry: an extra row, thicker band, deeper setting or second clasp. Count rows, pieces and clasps in T's physical jewelry and in G; a higher count in G is also MISSING_OR_EXTRA.
- Physical parts erased as if they were reflection, finding MISSING_OR_EXTRA: a lowest gemstone, front row, rear row, drop, chain or shank that is missing, shortened or sliced flat in G.

Judge what is reflection in the originals with this guide:

${REFLECTION_GUIDE}

END OF THE REFLECTION GUIDE. The remaining points to report for each region:`;
