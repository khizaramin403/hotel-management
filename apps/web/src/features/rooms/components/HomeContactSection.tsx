import Link from "next/link";
import { HomeSectionIcon } from "./HomeSectionIcon";

export function HomeContactSection() {
  return (
    <footer
      id="contact"
      aria-labelledby="contact-heading"
      className="scroll-mt-4 border-t border-line bg-canvas py-8 lg:py-12"
    >
      <div className="mx-auto max-w-container px-4 lg:px-6">
        <div className="mb-6">
          <h2
            id="contact-heading"
            className="m-0 font-serif text-[24px] font-semibold leading-[32px] text-ink md:text-[28px] md:leading-[36px]"
          >
            Contact
          </h2>
          <p className="mt-2 mb-0 max-w-[65ch] font-sans text-[16px] leading-[26px] text-muted">
            Reach Grand Hotel reception for booking assistance, arrival timing, or stay requests.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3 lg:gap-6">
          <div className="rounded-lg border border-line bg-neutral-0 p-5">
            <div className="mb-3 flex items-center gap-2 text-green-600">
              <HomeSectionIcon name="phone" className="text-[20px]" />
              <h3 className="m-0 font-sans text-[18px] font-semibold leading-[26px] text-ink">
                Front desk
              </h3>
            </div>
            <div className="space-y-2 font-sans text-[14px] leading-[22px] text-muted">
              <p className="m-0">
                <a
                  href="tel:+92515550140"
                  className="font-medium text-green-600 no-underline hover:underline"
                >
                  +92 51 555 0140
                </a>
              </p>
              <p className="m-0 flex items-center gap-2">
                <HomeSectionIcon name="mail" className="text-[16px] text-muted" />
                <a
                  href="mailto:reception@grandhotel.example"
                  className="font-medium text-green-600 no-underline hover:underline"
                >
                  reception@grandhotel.example
                </a>
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-line bg-neutral-0 p-5">
            <div className="mb-3 flex items-center gap-2 text-green-600">
              <HomeSectionIcon name="clock" className="text-[20px]" />
              <h3 className="m-0 font-sans text-[18px] font-semibold leading-[26px] text-ink">
                Hours & location
              </h3>
            </div>
            <div className="space-y-1.5 font-sans text-[14px] leading-[22px] text-muted">
              <p className="m-0">Reception open 24 hours daily</p>
              <p className="m-0">Check-in 2:00 PM · Check-out 12:00 PM</p>
              <p className="m-0 flex items-center gap-1.5">
                <HomeSectionIcon name="location" className="text-[16px] text-muted" />
                <span>14 Margalla Road, Islamabad</span>
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-line bg-neutral-0 p-5">
            <div className="mb-3 flex items-center gap-2 text-green-600">
              <HomeSectionIcon name="message" className="text-[20px]" />
              <h3 className="m-0 font-sans text-[18px] font-semibold leading-[26px] text-ink">
                Guest messaging
              </h3>
            </div>
            <p className="mt-0 mb-3 font-sans text-[14px] leading-[22px] text-muted">
              Signed-in guests can message or call reception directly from the guest chat page.
            </p>
            <Link
              href="/chat"
              className="inline-flex min-h-[44px] items-center rounded-md border border-line-strong bg-neutral-0 px-4 font-sans text-[14px] font-medium text-ink no-underline transition-colors hover:border-green-600 hover:bg-green-50 hover:text-green-600 lg:min-h-[40px]"
            >
              Chat with reception
            </Link>
          </div>
        </div>

        <div className="mt-8 border-t border-line pt-6 font-sans text-[13px] leading-[20px] text-muted">
          Grand Hotel · All room rates include applicable taxes at checkout.
        </div>
      </div>
    </footer>
  );
}
