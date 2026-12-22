import * as React from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog";
import { Button } from "./ui";

/**
 * Asks whether a new Kavita address is the server H-Tosho was connected to.
 * `problem` says why the new address could not be asked, if it failed.
 * `answer` gets null when the user cancels.
 */
export function SameServerDialog({
  problem,
  answer,
}: {
  problem?: string;
  answer: (sameServer: boolean | null) => void;
}) {
  // Back is blocked while the save waits, so take it as cancelling the save;
  // the dialog about unsaved changes could not be used over this one.
  React.useEffect(() => {
    const cancel = () => answer(null);
    window.addEventListener("popstate", cancel);
    return () => window.removeEventListener("popstate", cancel);
  }, [answer]);

  return (
    <Dialog open onOpenChange={() => answer(null)}>
      <DialogContent className="max-w-lg overflow-y-auto">
        <div className="flex flex-col gap-4 p-4 sm:p-5">
          <div className="pr-10">
            <DialogTitle>Is this the same Kavita server?</DialogTitle>
            <DialogDescription className="mt-1">
              {problem
                ? `${problem} H-Tosho can't tell whether this is the server you used before.`
                : "Kavita's installation ID is missing for the old or the new address, so H-Tosho can't tell whether this is the server you used before."}{" "}
              Nothing is saved until you answer.
            </DialogDescription>
          </div>
          <ul className="flex flex-col gap-3 text-sm">
            <li>
              <span className="font-medium">Same server:</span> your matches and
              Protected Fields move to the new address with everything else
              H-Tosho saved. Don&apos;t choose this for another server: they
              would apply to the wrong series.
            </li>
            <li>
              <span className="font-medium">Different server:</span> your
              matches and Protected Fields stay with the old address and return
              if you switch back. The new address starts without any, or with
              those you saved there before.
            </li>
          </ul>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={() => answer(null)}>
              Cancel
            </Button>
            <Button variant="outline" onClick={() => answer(false)}>
              Different server
            </Button>
            <Button variant="outline" onClick={() => answer(true)}>
              Same server
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
