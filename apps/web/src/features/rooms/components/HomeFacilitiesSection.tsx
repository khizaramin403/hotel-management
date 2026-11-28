import { HomeSectionIcon, type HomeSectionIconName } from "./HomeSectionIcon";

interface FacilityItem {
  title: string;
  description: string;
  icon: HomeSectionIconName;
}

const HOTEL_FACILITIES: readonly FacilityItem[] = [
  {
    title: "High-speed Wi-Fi",
    description: "Complimentary fiber internet across every guest room, lounge, and workspace.",
    icon: "wifi",
  },
  {
    title: "Daily breakfast",
    description: "Freshly prepared morning dining served daily from 7:00 AM to 10:30 AM.",
    icon: "coffee",
  },
  {
    title: "24/7 reception",
    description: "Round-the-clock front desk assistance with direct guest chat and audio calls.",
    icon: "reception",
  },
  {
    title: "Quiet workspaces",
    description: "Dedicated desks and climate-controlled rooms designed for focused work.",
    icon: "workspace",
  },
  {
    title: "Courtyard & balconies",
    description: "Bright garden views and private balconies available in Deluxe and Suite rooms.",
    icon: "sun",
  },
  {
    title: "Flexible arrival",
    description: "Check-in from 2:00 PM and check-out until 12:00 PM with luggage storage.",
    icon: "clock",
  },
];

export function HomeFacilitiesSection() {
  return (
    <section
      id="facilities"
      aria-labelledby="facilities-heading"
      className="scroll-mt-4 border-t border-line bg-neutral-0 py-8 lg:py-12"
    >
      <div className="mx-auto max-w-container px-4 lg:px-6">
        <div className="mb-6">
          <h2
            id="facilities-heading"
            className="m-0 font-serif text-[24px] font-semibold leading-[32px] text-ink md:text-[28px] md:leading-[36px]"
          >
            Facilities
          </h2>
          <p className="mt-2 mb-0 max-w-[65ch] font-sans text-[16px] leading-[26px] text-muted">
            Amenities and guest services available throughout your stay at Grand Hotel.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 lg:gap-6">
          {HOTEL_FACILITIES.map(({ title, description, icon }) => (
            <div key={title} className="rounded-lg border border-line bg-canvas p-5">
              <div className="mb-3 inline-flex h-10 w-10 items-center justify-center rounded-md border border-line bg-neutral-0 text-green-600">
                <HomeSectionIcon name={icon} className="text-[20px]" />
              </div>
              <h3 className="m-0 font-sans text-[18px] font-semibold leading-[26px] text-ink">
                {title}
              </h3>
              <p className="mt-1.5 mb-0 max-w-[65ch] font-sans text-[14px] leading-[22px] text-muted">
                {description}
              </p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
