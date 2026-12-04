#include "../good/helper.inc"

public OnGameModeInit()
{
	new total = Addd(1, 2);
	return TotallyUndefinedFunction(total);
}
